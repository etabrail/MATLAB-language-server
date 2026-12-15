// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import type { NavigationSourceRecord } from '../providers/navigation/MatlabNavigationProtocol'
import { buildCommittedSource, matchesIndexedFile } from './CommittedSource'
import FileInfoIndex from './FileInfoIndex'
import { ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import PathResolver from '../providers/navigation/PathResolver'
import {
    AssignLhsTarget,
    collectVarMentionsInStmts,
    collectWrittenVarsInStmts,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    findSafeLoopKeyAlias,
    getCachedOrExtractFileFieldPathIR,
    isValidMatlabFieldName,
    KeyLiteralItem,
    parseStaticRowStringArrayLiterals,
    ScopeFieldIR
} from './FieldPathExtractor'
import {
    ClassNameResolutionDeps,
    resolveStaticReceiverClass,
    StaticReceiverScopeContext
} from './StaticReceiverTypeResolver'
import {
    canonicalFileKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

// ============================================================================
// Public Response & Engine Types
// ============================================================================

export type FieldPathCompletenessStatus = 'complete' | 'partial' | 'unsupported'

export type FieldOccurrenceSyntaxKind =
    | 'dotted_write'
    | 'struct_literal'
    | 'setfield_literal'
    | 'dotted_read'
    | 'getfield_literal'
    | 'isfield_literal'
    | 'helper_read'
    | 'helper_existence_check'
    | 'helper_write'

export type FieldMatchRole =
    | 'exact'
    | 'ancestor_write'
    | 'descendant_write'
    | 'ancestor_access'
    | 'descendant_access'

export interface FieldPathOccurrence {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly enclosingScope: string
    readonly syntaxKind: FieldOccurrenceSyntaxKind
    readonly matchRole: FieldMatchRole
    readonly conditional: boolean
    readonly originLabel?: string
    readonly viaHelper?: string
}

export type FieldPathUnresolvedKind =
    | 'dynamic_field_access'
    | 'fieldnames_introspection'
    | 'dynamic_rmfield'
    | 'dynamic_setfield_getfield'
    | 'non_scalar_indexing'
    | 'unresolved_call_edge'
    | 'unknown_origin_access'
    | 'eval_or_assignin_taint'
    | 'nested_shared_mutation'
    | 'recursive_cycle'
    | 'fixed_point_not_converged'
    | 'mutated_persistent_storage'
    | 'loop_carried_taint'
    | 'try_catch_ambiguous'
    | 'unsupported_syntax'
    | 'unbound_param'

export interface FieldPathUnresolvedCandidate {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly category: 'producer' | 'reader' | 'existence_check' | 'all'
    readonly kind: FieldPathUnresolvedKind
    readonly reason: string
}

export interface FieldPathCategoryResult {
    readonly status: FieldPathCompletenessStatus
    readonly reasons: readonly string[]
    readonly items: readonly FieldPathOccurrence[]
}

export interface FieldPathQueryInfo {
    readonly uri: string
    readonly range: Range
    readonly rootVariable: string
    readonly fieldPath: readonly string[]
    readonly canonicalPath: string
    readonly enclosingScope: string
    readonly origins: readonly string[]
}

export interface FieldPathUsagesWithStatusResult {
    readonly status: FieldPathCompletenessStatus
    readonly reason?: string
    readonly workspaceScope: 'closed_world_indexed_workspace'
    readonly query?: FieldPathQueryInfo
    readonly producers: FieldPathCategoryResult
    readonly readers: FieldPathCategoryResult
    readonly existenceChecks: FieldPathCategoryResult
    readonly sources: readonly NavigationSourceRecord[]
    readonly unresolvedCandidates: readonly FieldPathUnresolvedCandidate[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export type StructFieldPresence = 'always' | 'conditional' | 'never'
export type StructFieldConsumption = 'required' | 'optional' | 'never'

export interface StructShapeSiteContext {
    readonly uri: string
    readonly expression: string
    readonly enclosingScope: string
    readonly syntaxKind: FieldOccurrenceSyntaxKind
    readonly conditional: boolean
    readonly viaHelper?: string
}

export interface StructShapeSite extends StructShapeSiteContext {
    readonly range: Range
}

export interface StructShapeFieldNode<TSite> {
    readonly name: string
    readonly path: string
    readonly produced: StructFieldPresence
    readonly consumed: StructFieldConsumption
    readonly hasExistenceCheck: boolean
    readonly status: FieldPathCompletenessStatus
    readonly truncatedByDepth?: boolean
    readonly producerCount: number
    readonly readerCount: number
    readonly existenceCheckCount: number
    readonly producers: readonly TSite[]
    readonly readers: readonly TSite[]
    readonly existenceChecks: readonly TSite[]
    readonly children: Readonly<Record<string, StructShapeFieldNode<TSite>>>
}

export interface StructShapeQueryInfo {
    readonly uri: string
    readonly range: Range
    readonly rootVariable: string
    readonly prefixPath: readonly string[]
    readonly canonicalPrefix: string
    readonly enclosingScope: string
    readonly origins: readonly string[]
}

export interface StructShapeAnalysis {
    readonly status: FieldPathCompletenessStatus
    readonly reason?: string
    readonly workspaceScope: 'closed_world_indexed_workspace'
    readonly query?: StructShapeQueryInfo
    readonly producedStatus: FieldPathCompletenessStatus
    readonly consumedStatus: FieldPathCompletenessStatus
    readonly maxDepth: number
    readonly truncatedByDepth: boolean
    readonly truncatedByFieldLimit: boolean
    readonly fieldCount: number
    readonly unresolvedCandidateCount: number
    readonly fields: Readonly<Record<string, StructShapeFieldNode<StructShapeSite>>>
    readonly sources: readonly NavigationSourceRecord[]
    readonly unresolvedCandidates: readonly FieldPathUnresolvedCandidate[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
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

type VersionId = string
type VersionSet = ReadonlySet<VersionId>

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
        readonly fields: ReadonlyMap<string, VersionSet>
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
        readonly init: VersionSet
        readonly label: string
    }
    | {
        readonly kind: 'unknown'
        readonly id: VersionId
        readonly uri: string
        readonly range: Range
        readonly originClass: UnknownOriginClass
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
}

interface RecordedAccess {
    readonly role: 'reader' | 'existence_check'
    readonly baseVersions: VersionSet
    readonly path: readonly string[]
    readonly occurrence: FieldPathOccurrence
    readonly rootVarName: string
    readonly enforcesPresence?: boolean
    readonly onlyForFormalQueryScope?: string
}

interface RecordedCursorSite {
    readonly uri: string
    readonly range: Range
    readonly rootVarName: string
    readonly path: readonly string[]
    readonly enclosingScope: string
    readonly scopeKey: string
    readonly cursorKind: 'read' | 'write' | 'struct_key' | 'rmfield_key' | 'isfield_key' | 'helper_key' | 'unsupported'
    readonly versions: VersionSet
    readonly unsupportedReason?: string
}

interface RecordedStructCursorSite {
    readonly uri: string
    readonly range: Range
    readonly rootVarName: string
    readonly prefixPath: readonly string[]
    readonly enclosingScope: string
    readonly scopeKey: string
    readonly cursorKind: 'param' | 'output' | 'var_read' | 'var_write' | 'dotted_root' | 'dotted_segment' | 'unsupported'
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

interface UnlinkedAccessRecord {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly role: 'producer' | 'reader' | 'existence_check' | 'all'
    readonly isDynamic: boolean
    readonly path: readonly string[]
    readonly baseVersions: VersionSet
    readonly kind?: FieldPathUnresolvedKind
    readonly reason: string
}

interface ScopeSummary {
    readonly scopeKey: string
    readonly outputs: readonly VersionSet[]
    readonly hasCallerEvalMutation: boolean
    readonly hasBaseEvalMutation: boolean
    readonly signature: string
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
    'dir',
    'whos'
])

const HARMLESS_PURE_EXTERNAL_BUILTINS = new Set([
    'string', 'char', 'double', 'single', 'logical', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'zeros', 'ones', 'nan', 'inf', 'true', 'false',
    'numel', 'length', 'size', 'isempty', 'isscalar', 'isstruct', 'isstring', 'ischar',
    'isnumeric', 'isfinite', 'isnan', 'isreal', 'islogical', 'ismissing', 'ismember',
    'isequal', 'sum', 'mean', 'abs', 'real', 'imag', 'max', 'min', 'log10', 'sqrt',
    'rand', 'randn', 'floor', 'ceil', 'round', 'mod', 'rem', 'sprintf', 'fprintf',
    'strcmp', 'strcmpi', 'sort', 'unique', 'lower', 'upper', 'strtrim', 'strlength',
    'fileread', 'fullfile', 'fileparts', 'error', 'rethrow', 'warning', 'assert',
    'nargin', 'nargout', 'exist', 'class', 'isa', 'disp', 'tic', 'toc', 'randstream'
])

const MAX_FIXED_POINT_ITERS = 8
const MAX_SHAPE_FIELDS = 500
const MAX_SHAPE_VISITS = 20_000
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
    if (scope.kind === 'all') {
        return true
    }
    if (scope.kind === 'exact') {
        return pathsOverlap(scope.path, path)
    }
    return pathsOverlap(scope.path, path)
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

class VersionGraph {
    private nextId = 1
    readonly nodes = new Map<VersionId, ValueVersionNode>()
    readonly nodeTaints = new Map<VersionId, NodeTaint[]>()
    readonly paramNodes = new Map<string, VersionId>() // `${scopeKey}::param::${idx}` -> VersionId
    readonly paramIncomingArgs = new Map<VersionId, Set<VersionId>>()
    readonly paramIncomingEdgeConditional = new Map<VersionId, Map<VersionId, boolean>>()
    readonly paramIncomingEdgeFromSpecializedOnly = new Map<VersionId, Map<VersionId, boolean>>()
    readonly symbolicOutputInstances = new Map<VersionId, Map<VersionId, boolean>>()
    readonly persistentNodes = new Map<string, VersionId>() // `${scopeKey}::pers::${varName}` -> VersionId
    readonly forwardAdj = new Map<VersionId, Set<VersionId>>()
    readonly reverseAdj = new Map<VersionId, Set<VersionId>>()
    private readonly pathPresenceMemo = new Map<string, 'always' | 'conditional' | 'never' | 'unknown'>()
    private readonly knownKeysMemo = new Map<string, { readonly keys: ReadonlySet<string>, readonly isComplete: boolean }>()
    private readonly projectNonScalarFalseMemo = new Set<string>()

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

    allocId (prefix: string): VersionId {
        const id = `${prefix}#${this.nextId}`
        this.nextId += 1
        return id
    }

    addNode (node: ValueVersionNode): VersionId {
        this.nodes.set(node.id, node)
        this.indexNodeEdges(node)
        return node.id
    }

    private addEdge (parentId: VersionId, childId: VersionId): void {
        let fwd = this.forwardAdj.get(parentId)
        if (fwd == null) {
            fwd = new Set()
            this.forwardAdj.set(parentId, fwd)
        }
        fwd.add(childId)
        let rev = this.reverseAdj.get(childId)
        if (rev == null) {
            rev = new Set()
            this.reverseAdj.set(childId, rev)
        }
        rev.add(parentId)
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
        activeNodeCounts: Map<VersionId, number>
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
            const memoKey = `${id}|${pathKey}`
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
                (
                    t.kind === 'dynamic_field_access' ||
                    t.kind === 'dynamic_rmfield' ||
                    t.kind === 'dynamic_setfield_getfield' ||
                    t.kind === 'non_scalar_indexing' ||
                    t.kind === 'eval_or_assignin_taint' ||
                    t.kind === 'mutated_persistent_storage' ||
                    t.kind === 'nested_shared_mutation'
                )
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
                            const sub = this.getPathPresenceInner(child, path.slice(1), inProgress, activeNodeCounts)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, path) || isPathPrefix(path, node.path)) {
                            nodeVal = 'always'
                        } else if (isPathPrefix(node.path, path)) {
                            const sub = this.getPathPresenceInner(node.rhs, path.slice(node.path.length), inProgress, activeNodeCounts)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        } else {
                            const sub = this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, path)) {
                            nodeVal = 'never'
                        } else {
                            const sub = this.getPathPresenceInner(node.prev, path, inProgress, activeNodeCounts)
                            nodeVal = sub.val
                            nodeCycle = sub.hitCycle
                        }
                        break
                    }
                    case 'copy': {
                        const sub = this.getPathPresenceInner(node.from, path, inProgress, activeNodeCounts)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = this.getPathPresenceInner(node.base, [...node.prefix, ...path], inProgress, activeNodeCounts)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        const sub = this.getPathPresenceInner(node.body, path, inProgress, activeNodeCounts)
                        nodeVal = sub.val
                        nodeCycle = sub.hitCycle
                        break
                    }
                    case 'branch_join': {
                        const brOutcomes: Array<'always' | 'conditional' | 'never' | 'unknown'> = []
                        for (const br of node.branches) {
                            const sub = this.getPathPresenceInner(br, path, inProgress, activeNodeCounts)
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
                        } else if (node.mode === 'fill_missing') {
                            if (dTop === 'always') {
                                const sub = this.getPathPresenceInner(node.dst, path, inProgress, activeNodeCounts)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (dTop === 'never') {
                                const sub = this.getPathPresenceInner(node.src, path, inProgress, activeNodeCounts)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (dTop === 'conditional') {
                                const subD = this.getPathPresenceInner(node.dst, path, inProgress, activeNodeCounts)
                                const subS = this.getPathPresenceInner(node.src, path, inProgress, activeNodeCounts)
                                nodeVal = combineOutcomes([subD.val, subS.val])
                                nodeCycle = nodeCycle || subD.hitCycle || subS.hitCycle
                            } else {
                                nodeVal = 'unknown'
                            }
                        } else {
                            if (sTop === 'always') {
                                const sub = this.getPathPresenceInner(node.src, path, inProgress, activeNodeCounts)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (sTop === 'never') {
                                const sub = this.getPathPresenceInner(node.dst, path, inProgress, activeNodeCounts)
                                nodeVal = sub.val
                                nodeCycle = nodeCycle || sub.hitCycle
                            } else if (sTop === 'conditional') {
                                const subS = this.getPathPresenceInner(node.src, path, inProgress, activeNodeCounts)
                                const subD = this.getPathPresenceInner(node.dst, path, inProgress, activeNodeCounts)
                                nodeVal = combineOutcomes([subS.val, subD.val])
                                nodeCycle = nodeCycle || subS.hitCycle || subD.hitCycle
                            } else {
                                nodeVal = 'unknown'
                            }
                        }
                        break
                    }
                    case 'persistent': {
                        if (node.mode === 'init_once') {
                            const sub = this.getPathPresenceInner(node.init, path, inProgress, activeNodeCounts)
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
                            const sub = this.getPathPresenceInner(incoming, path, inProgress, activeNodeCounts)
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
                    case 'unknown':
                        nodeVal = 'unknown'
                        break
                }
            } finally {
                inProgress.delete(memoKey)
                if (curStackCount === 0) {
                    activeNodeCounts.delete(id)
                } else {
                    activeNodeCounts.set(id, curStackCount)
                }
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
                (
                    t.kind === 'dynamic_field_access' ||
                    t.kind === 'dynamic_rmfield' ||
                    t.kind === 'dynamic_setfield_getfield' ||
                    t.kind === 'non_scalar_indexing' ||
                    t.kind === 'eval_or_assignin_taint' ||
                    t.kind === 'mutated_persistent_storage' ||
                    t.kind === 'nested_shared_mutation'
                )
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
                            if (node.mode === 'fill_missing') {
                                const dP = this.getTopLevelKeyPresence(node.dst, k)
                                if (dP !== 'never') {
                                    mergeSub(this.collectKnownTopLevelKeysInner(node.dst, prefix, inProgress, activeNodeCounts))
                                }
                                if (dP !== 'always') {
                                    mergeSub(this.collectKnownTopLevelKeysInner(node.src, prefix, inProgress, activeNodeCounts))
                                }
                                if (dP === 'unknown') {
                                    nodeComplete = false
                                }
                            } else {
                                const sP = this.getTopLevelKeyPresence(node.src, k)
                                if (sP !== 'never') {
                                    mergeSub(this.collectKnownTopLevelKeysInner(node.src, prefix, inProgress, activeNodeCounts))
                                }
                                if (sP !== 'always') {
                                    mergeSub(this.collectKnownTopLevelKeysInner(node.dst, prefix, inProgress, activeNodeCounts))
                                }
                                if (sP === 'unknown') {
                                    nodeComplete = false
                                }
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
                        nodeComplete = false
                        break
                }
            } finally {
                inProgress.delete(visitKey)
                if (curStackCount === 0) {
                    activeNodeCounts.delete(id)
                } else {
                    activeNodeCounts.set(id, curStackCount)
                }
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

    private canProjectAsNonScalar (
        baseSet: VersionSet,
        prefix: readonly string[],
        inProgress: Set<string> = new Set(),
        activeNodeCounts: Map<VersionId, number> = new Map()
    ): boolean {
        if (baseSet.size === 0) {
            return false
        }
        if (prefix.length === 0 || prefix.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return true
        }
        const pathKey = pathToKey(prefix)
        for (const id of baseSet) {
            const memoKey = `${id}|${pathKey}`
            if (this.projectNonScalarFalseMemo.has(memoKey)) {
                continue
            }
            const curStackCount = activeNodeCounts.get(id) ?? 0
            if (inProgress.has(memoKey) || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
                return true
            }
            const node = this.nodes.get(id)
            if (node == null) {
                continue
            }
            inProgress.add(memoKey)
            activeNodeCounts.set(id, curStackCount + 1)
            let canProj = false
            try {
                switch (node.kind) {
                    case 'struct_literal': {
                        if (node.shape !== 'scalar') {
                            canProj = true
                            break
                        }
                        const child = node.fields.get(prefix[0])
                        if (child != null && child.size > 0 && this.canProjectAsNonScalar(child, prefix.slice(1), inProgress, activeNodeCounts)) {
                            canProj = true
                        }
                        break
                    }
                    case 'write': {
                        if (pathsEqual(node.path, prefix)) {
                            if (node.rhs.size > 0) {
                                canProj = true
                            }
                        } else if (isPathPrefix(node.path, prefix)) {
                            if (this.canProjectAsNonScalar(node.rhs, prefix.slice(node.path.length), inProgress, activeNodeCounts)) {
                                canProj = true
                            }
                        } else if (isPathPrefix(prefix, node.path)) {
                            canProj = true
                        } else if (this.canProjectAsNonScalar(node.prev, prefix, inProgress, activeNodeCounts)) {
                            canProj = true
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefix)) {
                            break
                        }
                        if (isPathPrefix(prefix, node.path)) {
                            canProj = true
                            break
                        }
                        if (this.canProjectAsNonScalar(node.prev, prefix, inProgress, activeNodeCounts)) {
                            canProj = true
                        }
                        break
                    }
                    case 'copy':
                        canProj = this.canProjectAsNonScalar(node.from, prefix, inProgress, activeNodeCounts)
                        break
                    case 'project':
                        canProj = this.canProjectAsNonScalar(node.base, [...node.prefix, ...prefix], inProgress, activeNodeCounts)
                        break
                    case 'call_return':
                        canProj = this.canProjectAsNonScalar(node.body, prefix, inProgress, activeNodeCounts)
                        break
                    case 'branch_join':
                        canProj = node.branches.some(br => this.canProjectAsNonScalar(br, prefix, inProgress, activeNodeCounts))
                        break
                    case 'merge': {
                        // Order-independent check: do NOT consult paramIncomingArgs via getTopLevelKeyPresence
                        // while symbolic summaries are still being built across callers.
                        canProj =
                            this.canProjectAsNonScalar(node.dst, prefix, inProgress, activeNodeCounts) ||
                            this.canProjectAsNonScalar(node.src, prefix, inProgress, activeNodeCounts)
                        break
                    }
                    case 'persistent':
                        canProj = node.mode === 'mutated' || this.canProjectAsNonScalar(node.init, prefix, inProgress, activeNodeCounts)
                        break
                    case 'param':
                    case 'dynamic_write':
                    case 'dynamic_kill':
                    case 'dynamic_project':
                    case 'unknown':
                        canProj = true
                        break
                }
            } finally {
                inProgress.delete(memoKey)
                if (curStackCount === 0) {
                    activeNodeCounts.delete(id)
                } else {
                    activeNodeCounts.set(id, curStackCount)
                }
            }
            if (canProj) {
                return true
            }
            this.projectNonScalarFalseMemo.add(memoKey)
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
            base: new Set(baseSet),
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
        onMergeInstantiated?: (origMergeId: VersionId, clonedMergeId: VersionId, dst: VersionSet, src: VersionSet) => void
    ): VersionSet {
        const out = new Set<VersionId>()
        for (const id of rootSet) {
            const sub = this.instantiateNode(
                id,
                calleeScopeKey,
                callerArgs,
                callSiteId,
                uri,
                range,
                memo,
                new Set(),
                onMergeInstantiated
            )
            for (const s of sub) {
                out.add(s)
            }
        }
        return out
    }

    private instantiateNode (
        id: VersionId,
        calleeScopeKey: string,
        callerArgs: readonly VersionSet[],
        callSiteId: string,
        uri: string,
        range: Range,
        memo: Map<VersionId, VersionSet>,
        visiting: Set<VersionId>,
        onMergeInstantiated?: (origMergeId: VersionId, clonedMergeId: VersionId, dst: VersionSet, src: VersionSet) => void
    ): VersionSet {
        const cached = memo.get(id)
        if (cached != null) {
            return cached
        }
        if (visiting.has(id)) {
            return new Set([id])
        }
        const node = this.nodes.get(id)
        if (node == null) {
            return new Set()
        }

        if (node.kind === 'param' && node.scopeKey === calleeScopeKey) {
            const bound = callerArgs[node.paramIndex]
            const res = bound != null && bound.size > 0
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
        const instSet = (s: VersionSet): { readonly set: VersionSet, readonly changed: boolean } => {
            const next = new Set<VersionId>()
            let changed = false
            for (const item of s) {
                const sub = this.instantiateNode(
                    item,
                    calleeScopeKey,
                    callerArgs,
                    callSiteId,
                    uri,
                    range,
                    memo,
                    visiting,
                    onMergeInstantiated
                )
                if (sub.size !== 1 || !sub.has(item)) {
                    changed = true
                }
                for (const x of sub) {
                    next.add(x)
                }
            }
            return { set: next, changed }
        }

        switch (node.kind) {
            case 'copy': {
                const f = instSet(node.from)
                if (f.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('copy_i'), from: f.set })])
                }
                break
            }
            case 'project': {
                const b = instSet(node.base)
                if (b.changed) {
                    res = this.projectVersions(b.set, node.prefix, node.uri, node.range)
                }
                break
            }
            case 'write': {
                const p = instSet(node.prev)
                const r = instSet(node.rhs)
                if (p.changed || r.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('wr_i'), prev: p.set, rhs: r.set })])
                }
                break
            }
            case 'kill': {
                const p = instSet(node.prev)
                if (p.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('kill_i'), prev: p.set })])
                }
                break
            }
            case 'dynamic_write': {
                const p = instSet(node.prev)
                const s = instSet(node.sourceVersions)
                if (p.changed || s.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynwr_i'), prev: p.set, sourceVersions: s.set })])
                }
                break
            }
            case 'dynamic_kill': {
                const p = instSet(node.prev)
                if (p.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynkill_i'), prev: p.set })])
                }
                break
            }
            case 'dynamic_project': {
                const b = instSet(node.base)
                if (b.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('dynproj_i'), base: b.set })])
                }
                break
            }
            case 'branch_join': {
                let anyChanged = false
                const nextBranches: VersionSet[] = []
                for (const br of node.branches) {
                    const nb = instSet(br)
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
                        hasAbsentBranch: node.hasAbsentBranch
                    })])
                }
                break
            }
            case 'merge': {
                const d = instSet(node.dst)
                const s = instSet(node.src)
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
                    const nf = instSet(fv)
                    if (nf.changed) {
                        anyChanged = true
                    }
                    nextFields.set(k, nf.set)
                }
                if (anyChanged) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('sl_i'), fields: nextFields })])
                }
                break
            }
            case 'call_return': {
                const b = instSet(node.body)
                if (b.changed) {
                    res = new Set([this.addNode({ ...node, id: this.allocId('ret_i'), callSiteId: `${callSiteId}>${node.callSiteId}`, body: b.set })])
                }
                break
            }
            case 'unknown': {
                if (node.inputVersions.size > 0) {
                    const inp = instSet(node.inputVersions)
                    if (inp.changed) {
                        res = new Set([this.addNode({ ...node, id: this.allocId('unk_i'), inputVersions: inp.set })])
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

type VarEnv = Map<string, VersionSet>

function cloneEnv (env: VarEnv): VarEnv {
    const copy: VarEnv = new Map()
    for (const [k, v] of env.entries()) {
        copy.set(k, new Set(v))
    }
    return copy
}

function joinEnvs (envs: readonly VarEnv[], graph: VersionGraph): VarEnv {
    if (envs.length === 0) {
        return new Map()
    }
    if (envs.length === 1) {
        return cloneEnv(envs[0])
    }
    const allVars = new Set<string>()
    for (const e of envs) {
        for (const k of e.keys()) {
            allVars.add(k)
        }
    }
    const joined: VarEnv = new Map()
    for (const v of allVars) {
        // Fast path: if every incoming env carries the exact same non-empty VersionSet,
        // reuse it directly instead of allocating a fresh duplicate branch_join node!
        const firstVs = envs[0].get(v)
        if (
            firstVs != null &&
            firstVs.size > 0 &&
            envs.every(e => {
                const cur = e.get(v)
                return cur != null && setsEqual(cur, firstVs)
            })
        ) {
            joined.set(v, new Set(firstVs))
            continue
        }

        const distinctBranches: VersionSet[] = []
        let hasAbsentBranch = false

        const addBranchSet = (bSet: VersionSet): void => {
            if (bSet.size === 0) {
                hasAbsentBranch = true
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
            const vs = e.get(v)
            if (vs == null || vs.size === 0) {
                hasAbsentBranch = true
            } else {
                addBranchSet(vs)
            }
        }
        if (distinctBranches.length === 1 && !hasAbsentBranch) {
            joined.set(v, new Set(distinctBranches[0]))
        } else if (distinctBranches.length > 0) {
            const joinId = graph.addNode({
                kind: 'branch_join',
                id: graph.allocId('join'),
                branches: distinctBranches,
                hasAbsentBranch: hasAbsentBranch || undefined
            })
            joined.set(v, new Set([joinId]))
        }
    }
    return joined
}

interface ExecResult {
    readonly env: VarEnv
    readonly canFallThrough: boolean
    readonly hasNormalReturn: boolean
    readonly allPathsThrow: boolean
    readonly breakEnvs: VarEnv[]
    readonly continueEnvs: VarEnv[]
    readonly throwEnvs: VarEnv[]
}

export interface FindFieldPathUsagesOptions {
    readonly targetUri: string
    readonly position: Position
    readonly eligibleKeys: ReadonlySet<string>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
    readonly missingReleaseEnv: boolean
    readonly deps: FieldPathEngineDependencies
}

export interface DescribeStructShapeOptions extends FindFieldPathUsagesOptions {
    readonly maxDepth: number
}

interface WorkspaceFieldGraphBuildResult {
    readonly sourcesByKey: ReadonlyMap<string, NavigationSourceRecord>
    readonly canonicalTargetUri: string
    readonly targetKey: string
    readonly targetIR: FileFieldPathIR
    readonly allScopesByKey: ReadonlyMap<string, ScopeFieldIR>
    readonly graph: VersionGraph
    readonly recordedAccesses: readonly RecordedAccess[]
    readonly recordedCursors: readonly RecordedCursorSite[]
    readonly recordedStructCursors: readonly RecordedStructCursorSite[]
    readonly unlinkedAccesses: readonly UnlinkedAccessRecord[]
    readonly allWorkspaceSyntaxIssues: readonly FieldPathUnresolvedCandidate[]
    readonly nonConvergedScopes: ReadonlySet<string>
    readonly unspecializedLocalHelperScopes: ReadonlySet<string>
}

type FieldGraphOutcome = Pick<FindFieldPathUsagesOptions, 'failedFiles' | 'skippedFiles'> & (
    | { readonly ok: true, readonly data: WorkspaceFieldGraphBuildResult }
    | { readonly ok: false, readonly reason: string }
)

/** Project the graph's committed revisions onto only the locations that survived filtering and caps. */
function fieldSources (
    graph: WorkspaceFieldGraphBuildResult,
    ...groups: Array<Iterable<{ readonly uri: string }>>
): NavigationSourceRecord[] {
    const keys = new Set([graph.targetKey])
    for (const group of groups) {
        for (const site of group) keys.add(canonicalFileKey(site.uri))
    }
    return Array.from(keys, key => {
        const source = graph.sourcesByKey.get(key)
        if (source == null) throw new Error(`Field location has no committed source: ${key}`)
        return source
    })
}

function * shapeSites (fields: StructShapeAnalysis['fields']): Iterable<StructShapeSite> {
    for (const field of Object.values(fields)) {
        yield * field.producers
        yield * field.readers
        yield * field.existenceChecks
        yield * shapeSites(field.children)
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
    canonicalTargetUri: string,
    targetIR: FileFieldPathIR,
    deps: FieldPathEngineDependencies
): Promise<string | null> {
    if (rootVarName === '<struct>' || rootVarName === '<expr>') {
        return null
    }
    const ownedScopeContexts: StaticReceiverScopeContext[] = targetIR.scopes.map(s => ({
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
        isUriInWorkspace: deps.isUriInWorkspace
    }
    const receiverClass = await resolveStaticReceiverClass(
        rootVarName,
        curCtx,
        targetIR.codeInfo,
        canonicalTargetUri,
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

async function buildWorkspaceFieldGraph (options: FindFieldPathUsagesOptions): Promise<FieldGraphOutcome> {
    const { targetUri, eligibleKeys, deps } = options
    const canonicalTargetUri = toCanonicalFileUri(targetUri)
    const targetKey = canonicalFileKey(canonicalTargetUri)

    // 1. Extract cached FileFieldPathIR for every eligible indexed workspace file
    const fileIRs = new Map<string, FileFieldPathIR>()
    const allScopesByKey = new Map<string, ScopeFieldIR>()
    const scopesByFileKey = new Map<string, ScopeFieldIR[]>()
    const allWorkspaceSyntaxIssues: FieldPathUnresolvedCandidate[] = []
    const workspaceResolvableNamesLower = new Set<string>()

    if (!eligibleKeys.has(targetKey)) {
        return {
            ok: false,
            failedFiles: options.failedFiles,
            skippedFiles: options.skippedFiles,
            reason: `Target file is excluded from indexed workspace analysis: ${canonicalTargetUri}`
        }
    }

    const sourcesByKey = new Map<string, NavigationSourceRecord>()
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
        sourcesByKey.set(key, source)
        const ir = getCachedOrExtractFileFieldPathIR(entry.codeInfo, sourceText, entryFsPath, deps.inheritNestedImports)
        fileIRs.set(key, ir)
        scopesByFileKey.set(key, [...ir.scopes])
        for (const sc of ir.scopes) {
            allScopesByKey.set(sc.scopeKey, sc)
            if (sc.isPrimaryFunction || (sc.isClassMethod && sc.isStaticMethod)) {
                workspaceResolvableNamesLower.add(sc.shortName.toLowerCase())
            }
        }
        for (const issue of ir.syntaxIssues) {
            allWorkspaceSyntaxIssues.push({
                uri: issue.uri,
                range: issue.range,
                expression: issue.expression,
                category: 'all',
                kind: 'unsupported_syntax',
                reason: issue.reason
            })
        }
    }

    const coverage = {
        failedFiles: Array.from(failed.values()).sort(),
        skippedFiles: Array.from(skipped.values()).sort()
    }
    const targetIR = fileIRs.get(targetKey)
    if (targetIR == null) {
        return {
            ok: false,
            ...coverage,
            reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
        }
    }

    // 2. Pre-resolve all direct workspace calls (cached per (callerUri, calleeExpr))
    const callResolveCache = new Map<string, ScopeFieldIR | 'external' | 'ambiguous'>()
    const shadowedWorkspaceBuiltins = new Set<string>()
    const resolveCallTarget = async (
        callerScope: ScopeFieldIR,
        calleeName: string
    ): Promise<ScopeFieldIR | 'external' | 'ambiguous'> => {
        const fileKey = canonicalFileKey(callerScope.uri)
        const fileScopes = scopesByFileKey.get(fileKey) ?? []

        // (a) Direct bare call to nested function in parent/own scope, then file-local helper
        if (!calleeName.includes('.')) {
            const nestedMatch = fileScopes.find(s => s.parentScopeKey === callerScope.scopeKey && s.shortName === calleeName)
            if (nestedMatch != null) {
                return nestedMatch
            }
            if (callerScope.parentScopeKey != null) {
                const siblingNested = fileScopes.find(s => s.parentScopeKey === callerScope.parentScopeKey && s.shortName === calleeName)
                if (siblingNested != null) {
                    return siblingNested
                }
            }
            const localMatch = fileScopes.find(s => s.parentScopeKey == null && !s.isScriptGlobal && !s.isClassMethod && s.shortName === calleeName)
            if (localMatch != null) {
                return localMatch
            }
        }

        // Check static method on same classdef if qualified
        const cacheKey = `${callerScope.scopeKey}|${calleeName}`
        const cached = callResolveCache.get(cacheKey)
        if (cached != null) {
            return cached
        }

        const imports = callerScope.importTable.getScopeImports()
        const parts = calleeName.split('.')
        const candidateExprs: string[] = []
        const exact = imports.exactByAlias.get(parts[0])
        if (exact != null) {
            candidateExprs.push(parts.length > 1 ? `${exact}.${parts.slice(1).join('.')}` : exact)
        } else {
            if (imports.wildcardPrefixes.length > 0) {
                for (const prefix of imports.wildcardPrefixes) {
                    candidateExprs.push(`${prefix}.${calleeName}`)
                }
            }
            candidateExprs.push(calleeName)
        }

        const resolvedTargets: ScopeFieldIR[] = []
        const seenScopeKeys = new Set<string>()

        for (const expr of candidateExprs) {
            const exprParts = expr.split('.')
            const lastLower = exprParts[exprParts.length - 1].toLowerCase()
            const prevLower = exprParts.length >= 2 ? exprParts[exprParts.length - 2].toLowerCase() : null
            if (
                !workspaceResolvableNamesLower.has(lastLower) &&
                (prevLower == null || !workspaceResolvableNamesLower.has(prevLower))
            ) {
                continue
            }
            const res = await deps.pathResolver.resolvePathDetailed(expr, callerScope.uri, '')
            if (res.status === 'error') {
                shadowedWorkspaceBuiltins.add(cacheKey)
                continue
            }
            if (res.status === 'resolved' && deps.isUriInWorkspace(res.uri)) {
                shadowedWorkspaceBuiltins.add(cacheKey)
                const targetFileScopes = scopesByFileKey.get(res.canonicalKey) ?? []
                // Primary function match
                const primary = targetFileScopes.find(s => s.isPrimaryFunction)
                if (primary != null && !seenScopeKeys.has(primary.scopeKey)) {
                    seenScopeKeys.add(primary.scopeKey)
                    resolvedTargets.push(primary)
                    continue
                }
                // Static method match (e.g., `aa.internal.validate.realScalarInRange` -> class `validate`, method `realScalarInRange`)
                const lastSeg = expr.split('.').pop()
                if (lastSeg != null) {
                    const staticMethod = targetFileScopes.find(s => s.isClassMethod && s.isStaticMethod && s.shortName === lastSeg)
                    if (staticMethod != null && !seenScopeKeys.has(staticMethod.scopeKey)) {
                        seenScopeKeys.add(staticMethod.scopeKey)
                        resolvedTargets.push(staticMethod)
                    }
                }
            }
        }

        let outcome: ScopeFieldIR | 'external' | 'ambiguous' = 'external'
        if (resolvedTargets.length === 1) {
            outcome = resolvedTargets[0]
        } else if (resolvedTargets.length > 1) {
            outcome = 'ambiguous'
        }
        callResolveCache.set(cacheKey, outcome)
        return outcome
    }

    // Pre-collect all CallExpr callee names per scope so the fixed-point loop is purely synchronous & fast!
    const preResolvedCalls = new Map<string, ScopeFieldIR | 'external' | 'ambiguous'>()
    const collectCallsInExpr = (expr: FieldExpr, localVars: ReadonlySet<string>, out: Set<string>): void => {
        switch (expr.kind) {
            case 'var':
                if (!localVars.has(expr.name)) {
                    out.add(expr.name)
                }
                break
            case 'call':
                out.add(expr.calleeName)
                for (const a of expr.args) {
                    collectCallsInExpr(a, localVars, out)
                }
                break
            case 'dynamic_field':
                collectCallsInExpr(expr.base, localVars, out)
                collectCallsInExpr(expr.keyExpr, localVars, out)
                break
            case 'indexed_access':
                collectCallsInExpr(expr.base, localVars, out)
                for (const idx of expr.indexExprs) {
                    collectCallsInExpr(idx, localVars, out)
                }
                for (const seg of expr.trailingSegments) {
                    if (seg.kind === 'dynamic') {
                        collectCallsInExpr(seg.keyExpr, localVars, out)
                    } else if (seg.kind === 'index') {
                        for (const idx of seg.indexExprs) {
                            collectCallsInExpr(idx, localVars, out)
                        }
                    }
                }
                break
            case 'struct_literal':
                for (const e of expr.entries) {
                    collectCallsInExpr(e.value, localVars, out)
                }
                for (const dk of expr.dynamicKeyExprs) {
                    collectCallsInExpr(dk, localVars, out)
                }
                if (expr.conversionArg != null) {
                    collectCallsInExpr(expr.conversionArg, localVars, out)
                }
                break
            case 'isfield':
            case 'rmfield':
                collectCallsInExpr(expr.base, localVars, out)
                if (expr.dynamicKey != null) {
                    collectCallsInExpr(expr.dynamicKey, localVars, out)
                }
                break
            case 'fieldnames':
                collectCallsInExpr(expr.base, localVars, out)
                break
            case 'setfield':
            case 'getfield':
            case 'orderfields':
                for (const a of expr.allArgs) {
                    collectCallsInExpr(a, localVars, out)
                }
                break
            case 'cell_literal':
                for (const el of expr.elements) {
                    collectCallsInExpr(el, localVars, out)
                }
                break
            case 'short_circuit':
                for (const op of expr.operands) {
                    collectCallsInExpr(op, localVars, out)
                }
                break
            case 'unary_not':
                collectCallsInExpr(expr.operand, localVars, out)
                break
            case 'composite':
                for (const s of expr.subExprs) {
                    collectCallsInExpr(s, localVars, out)
                }
                break
            case 'anonymous_func':
                collectCallsInExpr(expr.bodyExpr, localVars, out)
                break
            default:
                break
        }
    }
    const collectCallsInTarget = (lhs: AssignLhsTarget, localVars: ReadonlySet<string>, out: Set<string>): void => {
        if (lhs.kind === 'dynamic_field') {
            collectCallsInExpr(lhs.keyExpr, localVars, out)
            for (const te of lhs.trailingExprs ?? []) {
                collectCallsInExpr(te, localVars, out)
            }
        } else if (lhs.kind === 'indexed') {
            for (const idx of lhs.indexExprs) {
                collectCallsInExpr(idx, localVars, out)
            }
        }
    }
    const collectCallsInStmts = (stmts: readonly FieldStmt[], localVars: ReadonlySet<string>, out: Set<string>): void => {
        for (const s of stmts) {
            if (s.kind === 'assign') {
                collectCallsInTarget(s.lhs, localVars, out)
                collectCallsInExpr(s.rhs, localVars, out)
            } else if (s.kind === 'multi_assign') {
                for (const t of s.targets) {
                    collectCallsInTarget(t, localVars, out)
                }
                collectCallsInExpr(s.rhs, localVars, out)
            } else if (s.kind === 'expr') {
                collectCallsInExpr(s.expr, localVars, out)
            } else if (s.kind === 'branch') {
                if (s.switchExpr != null) {
                    collectCallsInExpr(s.switchExpr, localVars, out)
                }
                for (const b of s.branches) {
                    if (b.condExpr != null) {
                        collectCallsInExpr(b.condExpr, localVars, out)
                    }
                    collectCallsInStmts(b.body, localVars, out)
                }
            } else if (s.kind === 'loop') {
                if (s.iterOrCondExpr != null) {
                    collectCallsInExpr(s.iterOrCondExpr, localVars, out)
                }
                if (s.loopKind === 'for' && s.isParfor !== true && s.loopVar != null) {
                    out.add('char')
                    out.add('string')
                }
                collectCallsInStmts(s.body, localVars, out)
            } else if (s.kind === 'try_catch') {
                collectCallsInStmts(s.tryBody, localVars, out)
                if (s.catchBody != null) {
                    collectCallsInStmts(s.catchBody, localVars, out)
                }
            } else if (s.kind === 'struct_merge') {
                collectCallsInExpr(s.srcExpr, localVars, out)
                for (const b of s.requiredBuiltins) {
                    out.add(b)
                }
                collectCallsInStmts(s.fallbackStmts, localVars, out)
            }
        }
    }

    for (const sc of allScopesByKey.values()) {
        const names = new Set<string>()
        collectCallsInStmts(sc.statements, sc.localVarNames, names)
        for (const name of names) {
            const resolved = await resolveCallTarget(sc, name)
            preResolvedCalls.set(`${sc.scopeKey}|${name}`, resolved)
        }
    }

    const isBuiltinShadowedInWorkspace = (sc: ScopeFieldIR, builtinName: string): boolean => {
        if (sc.shadowedBuiltins.has(builtinName)) {
            return true
        }
        const key = `${sc.scopeKey}|${builtinName}`
        if (shadowedWorkspaceBuiltins.has(key)) {
            return true
        }
        const resolved = preResolvedCalls.get(key)
        return resolved != null && resolved !== 'external'
    }

    // Cross-file transitive alwaysThrows fixed point across all resolved call edges
    const alwaysThrowsScopes = new Set<string>()
    for (const sc of allScopesByKey.values()) {
        if (sc.alwaysThrows) {
            alwaysThrowsScopes.add(sc.scopeKey)
        }
    }
    const isDirectAlwaysThrowExprCrossFile = (sc: ScopeFieldIR, expr: FieldExpr): boolean => {
        if (expr.kind === 'call') {
            const cname = expr.calleeName
            if ((cname === 'error' || cname === 'rethrow') && !isBuiltinShadowedInWorkspace(sc, cname)) {
                return true
            }
            const resolved = preResolvedCalls.get(`${sc.scopeKey}|${cname}`)
            return resolved != null && resolved !== 'external' && resolved !== 'ambiguous' && alwaysThrowsScopes.has(resolved.scopeKey)
        }
        if (
            expr.kind === 'var' &&
            !sc.localVarNames.has(expr.name) &&
            !sc.globalVars.has(expr.name) &&
            !sc.persistentVars.has(expr.name)
        ) {
            const resolved = preResolvedCalls.get(`${sc.scopeKey}|${expr.name}`)
            return resolved != null && resolved !== 'external' && resolved !== 'ambiguous' && alwaysThrowsScopes.has(resolved.scopeKey)
        }
        return false
    }
    const analyzeBlockThrowOutcomeCrossFile = (
        sc: ScopeFieldIR,
        stmts: readonly FieldStmt[]
    ): { readonly alwaysThrows: boolean, readonly mayReturn: boolean, readonly mayBreakOrContinue: boolean } => {
        let sawMayReturn = false
        let sawMayBreakOrContinue = false
        for (const stmt of stmts) {
            if (stmt.kind === 'return') {
                return { alwaysThrows: false, mayReturn: true, mayBreakOrContinue: sawMayBreakOrContinue }
            }
            if (stmt.kind === 'break' || stmt.kind === 'continue') {
                return { alwaysThrows: false, mayReturn: sawMayReturn, mayBreakOrContinue: true }
            }
            if (stmt.kind === 'expr' && isDirectAlwaysThrowExprCrossFile(sc, stmt.expr)) {
                return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
            }
            if ((stmt.kind === 'assign' || stmt.kind === 'multi_assign') && isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
            }
            if (stmt.kind === 'struct_merge' && stmt.requiredBuiltins.some(b => isBuiltinShadowedInWorkspace(sc, b))) {
                const fbOutcome = analyzeBlockThrowOutcomeCrossFile(sc, stmt.fallbackStmts)
                if (fbOutcome.alwaysThrows) {
                    return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn || fbOutcome.mayReturn, mayBreakOrContinue: sawMayBreakOrContinue || fbOutcome.mayBreakOrContinue }
                }
                if (fbOutcome.mayReturn) {
                    sawMayReturn = true
                }
                if (fbOutcome.mayBreakOrContinue) {
                    sawMayBreakOrContinue = true
                }
            } else if (stmt.kind === 'branch') {
                const bOutcomes = stmt.branches.map(b => analyzeBlockThrowOutcomeCrossFile(sc, b.body))
                const branchAlwaysThrows = stmt.hasElseOrOtherwise && bOutcomes.length > 0 && bOutcomes.every(o => o.alwaysThrows)
                const branchMayReturn = bOutcomes.some(o => o.mayReturn)
                const branchMayBreakOrContinue = bOutcomes.some(o => o.mayBreakOrContinue)
                if (branchAlwaysThrows) {
                    return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
                }
                if (branchMayReturn) {
                    sawMayReturn = true
                }
                if (branchMayBreakOrContinue) {
                    sawMayBreakOrContinue = true
                }
            } else if (stmt.kind === 'loop') {
                const bodyOutcome = analyzeBlockThrowOutcomeCrossFile(sc, stmt.body)
                if (
                    stmt.loopKind === 'for' &&
                    stmt.isParfor !== true &&
                    stmt.iterOrCondExpr != null
                ) {
                    const staticKeys = parseStaticRowStringArrayLiterals(stmt.iterOrCondExpr)
                    if (
                        staticKeys != null &&
                        staticKeys.length >= 1 &&
                        bodyOutcome.alwaysThrows &&
                        !bodyOutcome.mayReturn &&
                        !bodyOutcome.mayBreakOrContinue
                    ) {
                        return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
                    }
                }
                if (bodyOutcome.mayReturn) {
                    sawMayReturn = true
                }
            } else if (stmt.kind === 'try_catch') {
                const tryOutcome = analyzeBlockThrowOutcomeCrossFile(sc, stmt.tryBody)
                const catchOutcome = stmt.catchBody != null
                    ? analyzeBlockThrowOutcomeCrossFile(sc, stmt.catchBody)
                    : null
                if (tryOutcome.alwaysThrows && catchOutcome?.alwaysThrows === true) {
                    return { alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
                }
                if (tryOutcome.mayReturn || catchOutcome?.mayReturn === true) {
                    sawMayReturn = true
                }
                if (tryOutcome.mayBreakOrContinue || catchOutcome?.mayBreakOrContinue === true) {
                    sawMayBreakOrContinue = true
                }
            }
        }
        return { alwaysThrows: false, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
    }
    let atChanged = true
    while (atChanged) {
        atChanged = false
        for (const sc of allScopesByKey.values()) {
            if (alwaysThrowsScopes.has(sc.scopeKey) || sc.isScriptGlobal) {
                continue
            }
            if (analyzeBlockThrowOutcomeCrossFile(sc, sc.statements).alwaysThrows) {
                alwaysThrowsScopes.add(sc.scopeKey)
                atChanged = true
            }
        }
    }

    // 3. Joint Bounded Fixed-Point Construction of Directed Value-Version Graph & Summaries
    //    Use a deterministic single-pass graph per iteration while tracking convergence by
    //    structural summary & call-edge signatures (not ephemeral node IDs).
    let graph = new VersionGraph()
    let summaries = new Map<string, ScopeSummary>()
    let prevCallEdgeSigs = new Set<string>()
    let recordedAccesses: RecordedAccess[] = []
    let recordedCursors: RecordedCursorSite[] = []
    let recordedStructCursors: RecordedStructCursorSite[] = []
    let unlinkedAccesses: UnlinkedAccessRecord[] = []
    const scopeCallerEvalTainted = new Set<string>()
    const scopeBaseEvalTainted = new Set<string>()
    const persistentArgDependentGuards = new Set<string>()
    const nonConvergedScopes = new Set<string>()
    const recursiveCycleScopes = new Set<string>()
    const helperCalledUnspecialized = new Set<string>()
    let unspecializedLocalHelperScopes = new Set<string>()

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

    const runFixedPointIteration = (
        recordSites: boolean
    ): { readonly changed: boolean, readonly dirtyScopes: Set<string> } => {
        const iterGraph = new VersionGraph()
        const nextSummaries = new Map<string, ScopeSummary>()
        const iterCallEdgeSigs = new Set<string>()
        const iterAccesses: RecordedAccess[] = []
        const iterCursors: RecordedCursorSite[] = []
        const iterStructCursors: RecordedStructCursorSite[] = []
        const iterUnlinked: UnlinkedAccessRecord[] = []
        const iterPendingMerges: PendingStructMerge[] = []
        const iterPendingMergesById = new Map<VersionId, PendingStructMerge>()
        const iterUnspecializedHelpers = new Set<string>()
        const dirtyScopes = new Set<string>()
        let changed = false
        let iterUnrollSteps = 0

        const isRecordable = recordSites
        // Pre-compute symbolic output summaries in the current iterGraph on demand (memoized per scopeKey)
        const currentIterSummaries = new Map<string, { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean }>()

        const evaluateScope = (
            sc: ScopeFieldIR,
            argBindings: readonly VersionSet[] | null,
            keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
            keyListSubst: ReadonlyMap<string, readonly KeyLiteralItem[]> | null,
            helperContext: { readonly helperName: string, readonly callSiteUri: string, readonly callSiteRange: Range, readonly callSiteExpr: string } | null,
            callStack: ReadonlySet<string>,
            specializationDepth: number,
            callSiteConditional = false
        ): { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean } => {
            const hasKeySpecParams = sc.keyParamIndices.length > 0 || sc.keyListParamIndices.length > 0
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
            const specializedKeyParamNames = new Set<string>(
                isUnspecializedLocalHelper
                    ? sc.keyParamIndices
                        .map(idx => sc.inputParams[idx])
                        .filter((n): n is string => n != null)
                    : []
            )
            let activeKeySubst: ReadonlyMap<string, KeyLiteralItem> | null = keySubst
            let activeEnforcingIsfields: ReadonlySet<FieldExpr> | null = null
            let activeEnforcedIndices: number[] | null = null
            let scopeUnrollSteps = 0
            let scopeLoopIters = 0
            const emitUnlinkedHere = isRecordable && !isUnspecializedLocalHelper
            const env: VarEnv = new Map()
            const returnExitEnvs: VarEnv[] = []
            let callerEvalMutated = sc.hasCallerWorkspaceMutation
            let baseEvalMutated = sc.hasBaseWorkspaceMutation

            const recordStructCursorIfTargetFile = (site: RecordedStructCursorSite): void => {
                if (isRecordable && helperContext == null && canonicalFileKey(site.uri) === targetKey) {
                    iterStructCursors.push(site)
                }
            }

            // Initialize formal input parameters
            const isGuaranteedSelfReceiver =
                sc.isClassMethod &&
                !sc.isStaticMethod &&
                !sc.isConstructor &&
                !OVERLOADABLE_OPERATOR_METHODS.has(sc.shortName)
            for (let k = 0; k < sc.inputParams.length; k++) {
                const pName = sc.inputParams[k]
                if (pName == null) {
                    continue
                }
                if (argBindings != null) {
                    env.set(pName, argBindings[k] != null ? new Set(argBindings[k]) : new Set())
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
                    env.set(pName, new Set([objId]))
                } else {
                    const paramId = iterGraph.getOrCreateParam(sc.scopeKey, k, `${sc.qualifiedName}#param[${k}](${pName})`)
                    env.set(pName, new Set([paramId]))
                }
                const paramRange = sc.inputParamRanges[k]
                if (paramRange != null) {
                    recordStructCursorIfTargetFile({
                        uri: sc.uri,
                        range: paramRange,
                        rootVarName: pName,
                        prefixPath: [],
                        enclosingScope: sc.qualifiedName,
                        scopeKey: sc.scopeKey,
                        cursorKind: 'param',
                        versions: env.get(pName) ?? new Set()
                    })
                }
            }
            if (sc.isConstructor && sc.outputParams.length > 0 && sc.outputParams[0] != null) {
                const ctorObjName = sc.outputParams[0]
                if (!env.has(ctorObjName)) {
                    const ctorObjId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('cls_ctor'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'independent_external_api',
                        inputVersions: new Set(),
                        reason: `Constructor output "${ctorObjName}" in ${sc.qualifiedName} is a class instance.`
                    })
                    env.set(ctorObjName, new Set([ctorObjId]))
                }
            }

            // Initialize persistent variables
            for (const [pName, cls] of sc.persistentClassifications.entries()) {
                const persId = iterGraph.addNode({
                    kind: 'persistent',
                    id: iterGraph.allocId('pers'),
                    scopeKey: sc.scopeKey,
                    varName: pName,
                    mode: cls.mode,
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
                env.set(pName, new Set([persId]))
            }

            // Initialize global variables conservatively as unknown
            for (const gName of sc.globalVars) {
                if (!env.has(gName)) {
                    const gId = iterGraph.addNode({
                        kind: 'unknown',
                        id: iterGraph.allocId('glob'),
                        uri: sc.uri,
                        range: sc.range,
                        originClass: 'opaque_expr',
                        inputVersions: new Set(),
                        reason: `Global variable "${gName}" may be read or mutated across workspaces.`
                    })
                    env.set(gName, new Set([gId]))
                }
            }

            // Helper: apply post-statement dynamic mutation versions to all tracked variables in `targetEnv`
            // without retroactively tainting historical versions created before the eval/load/clear/base-mutation!
            const applyWorkspaceDynamicMutation = (
                targetEnv: VarEnv,
                mutationRange: Range,
                mutationExpr: string,
                mutationReason: string,
                options?: { readonly onlyScriptOrGlobal?: boolean, readonly mayReadPreState?: boolean }
            ): void => {
                const onlyScriptOrGlobal = options?.onlyScriptOrGlobal === true
                const mayReadPreState = options?.mayReadPreState === true
                for (const [vName, vs] of Array.from(targetEnv.entries())) {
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
                    targetEnv.set(vName, new Set([dynId]))
                }
            }

            // Attach nested-shared mutation taints at scope exit (nested closures can mutate shared vars on any call).
            // Eval/assignin/run/load/clear mutations are applied inline at statement/call points (non-retroactive).
            const attachScopeTaints = (targetEnv: VarEnv): void => {
                for (const mutVar of sc.nestedMutatedVars) {
                    const vs = targetEnv.get(mutVar)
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

            const getVarVersions = (name: string, range: Range): VersionSet => {
                const existing = env.get(name)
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

            const recordSiteIfTargetFile = (site: RecordedCursorSite): void => {
                if (isRecordable && canonicalFileKey(site.uri) === targetKey) {
                    iterCursors.push(site)
                }
            }

            const emitRead = (
                baseVersions: VersionSet,
                path: readonly string[],
                rootVarName: string,
                occRange: Range,
                exprText: string,
                syntaxKind: FieldOccurrenceSyntaxKind,
                conditional: boolean
            ): void => {
                if (!isRecordable) {
                    return
                }
                const effUri = helperContext?.callSiteUri ?? sc.uri
                const effRange = helperContext?.callSiteRange ?? occRange
                const effExpr = helperContext?.callSiteExpr ?? exprText
                const effKind: FieldOccurrenceSyntaxKind = helperContext != null ? 'helper_read' : syntaxKind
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
                iterAccesses.push({
                    role: 'reader',
                    baseVersions,
                    path,
                    occurrence: occ,
                    rootVarName
                })
                iterUnlinked.push({
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    role: 'reader',
                    isDynamic: false,
                    path,
                    baseVersions,
                    reason: `Unlinked read "${effExpr}".`
                })
            }

            const emitExistenceCheck = (
                baseVersions: VersionSet,
                path: readonly string[],
                rootVarName: string,
                occRange: Range,
                exprText: string,
                conditional: boolean
            ): void => {
                if (!isRecordable) {
                    return
                }
                const effUri = helperContext?.callSiteUri ?? sc.uri
                const effRange = helperContext?.callSiteRange ?? occRange
                const effExpr = helperContext?.callSiteExpr ?? exprText
                const occ: FieldPathOccurrence = {
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    enclosingScope: sc.qualifiedName,
                    syntaxKind: helperContext != null ? 'helper_existence_check' : 'isfield_literal',
                    matchRole: 'exact',
                    conditional,
                    viaHelper: helperContext?.helperName
                }
                iterAccesses.push({
                    role: 'existence_check',
                    baseVersions,
                    path,
                    occurrence: occ,
                    rootVarName
                })
                iterUnlinked.push({
                    uri: effUri,
                    range: effRange,
                    expression: effExpr,
                    role: 'existence_check',
                    isDynamic: false,
                    path,
                    baseVersions,
                    reason: `Unlinked existence check "${effExpr}".`
                })
            }

            const evalExpr = (expr: FieldExpr, conditional: boolean, curEnv: VarEnv, suppressBaseRead = false): VersionSet => {
                // Temporarily swap active env reference via parameter
                const getVar = (name: string, r: Range): VersionSet => {
                    const ex = curEnv.get(name)
                    if (ex != null && ex.size > 0) {
                        return ex
                    }
                    return getVarVersions(name, r)
                }

                switch (expr.kind) {
                    case 'literal':
                        return new Set()
                    case 'var': {
                        if (activeKeySubst?.has(expr.name) === true) {
                            return new Set()
                        }
                        if (
                            !curEnv.has(expr.name) &&
                            !sc.localVarNames.has(expr.name) &&
                            !sc.globalVars.has(expr.name) &&
                            !sc.persistentVars.has(expr.name)
                        ) {
                            const resolvedBare = preResolvedCalls.get(`${sc.scopeKey}|${expr.name}`)
                            if (resolvedBare != null && resolvedBare !== 'external' && resolvedBare !== 'ambiguous') {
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
                        const varVs = getVar(expr.name, expr.range)
                        if (
                            curEnv.has(expr.name) ||
                            sc.localVarNames.has(expr.name) ||
                            sc.globalVars.has(expr.name) ||
                            sc.persistentVars.has(expr.name)
                        ) {
                            recordStructCursorIfTargetFile({
                                uri: sc.uri,
                                range: expr.range,
                                rootVarName: expr.name,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'var_read',
                                versions: varVs
                            })
                        }
                        return varVs
                    }
                    case 'dotted_access': {
                        const rootVs = getVar(expr.rootName, expr.componentRanges[0])
                        recordStructCursorIfTargetFile({
                            uri: sc.uri,
                            range: expr.componentRanges[0],
                            rootVarName: expr.rootName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'dotted_root',
                            versions: rootVs
                        })
                        // Record cursor site for each field segment in the dotted chain!
                        for (let i = 0; i < expr.path.length; i++) {
                            const prefixPath = expr.path.slice(0, i + 1)
                            recordSiteIfTargetFile({
                                uri: sc.uri,
                                range: expr.componentRanges[i + 1],
                                rootVarName: expr.rootName,
                                path: prefixPath,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'read',
                                versions: rootVs
                            })
                            recordStructCursorIfTargetFile({
                                uri: sc.uri,
                                range: expr.componentRanges[i + 1],
                                rootVarName: expr.rootName,
                                prefixPath,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_segment',
                                versions: rootVs
                            })
                        }
                        if (!suppressBaseRead) {
                            emitRead(
                                rootVs,
                                expr.path,
                                expr.rootName,
                                expr.componentRanges[expr.componentRanges.length - 1],
                                expr.rawText,
                                'dotted_read',
                                conditional
                            )
                        }
                        return iterGraph.projectVersions(rootVs, expr.path, sc.uri, expr.range)
                    }
                    case 'dynamic_field': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        // Check parametric key substitution!
                        const subst = expr.keyVarName != null ? activeKeySubst?.get(expr.keyVarName) : undefined
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return new Set()
                            }
                            const rootName = expr.base.kind === 'var'
                                ? expr.base.name
                                : (expr.base.kind === 'dotted_access' ? expr.base.rootName : '<expr>')
                            if (helperContext == null) {
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: subst.range,
                                    rootVarName: rootName,
                                    path: [subst.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'helper_key',
                                    versions: baseVs
                                })
                            }
                            emitRead(baseVs, [subst.key], rootName, subst.range, expr.rawText, 'helper_read', conditional)
                            return iterGraph.projectVersions(baseVs, [subst.key], sc.uri, expr.range)
                        }
                        if (expr.keyVarName != null && specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
                            // Handled by per-call-site specialization; do not taint symbolic struct params when no unspecialized call exists
                            return new Set()
                        }
                        evalExpr(expr.keyExpr, conditional, curEnv)
                        recordSiteIfTargetFile({
                            uri: sc.uri,
                            range: expr.keyRange,
                            rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                            path: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'unsupported',
                            versions: baseVs,
                            unsupportedReason: `Dynamic field selector "${expr.rawText}" cannot be statically targeted.`
                        })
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
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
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
                        const baseVs = evalExpr(expr.base, conditional, curEnv)
                        for (const idx of expr.indexExprs) {
                            evalExpr(idx, conditional, curEnv)
                        }
                        let hasDynamic = false
                        const staticTrail: string[] = []
                        for (const seg of expr.trailingSegments) {
                            if (seg.kind === 'static') {
                                staticTrail.push(seg.name)
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: seg.range,
                                    rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                    path: staticTrail,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'unsupported',
                                    versions: baseVs,
                                    unsupportedReason: `Non-scalar indexed field access "${expr.rawText}" is not supported as a static target.`
                                })
                            } else if (seg.kind === 'dynamic') {
                                hasDynamic = true
                                evalExpr(seg.keyExpr, conditional, curEnv)
                            } else {
                                for (const idx of seg.indexExprs) {
                                    evalExpr(idx, conditional, curEnv)
                                }
                            }
                        }
                        const reason = hasDynamic
                            ? `Indexed dynamic field access "${expr.rawText}".`
                            : `Non-scalar indexed access "${expr.rawText}".`
                        iterGraph.addTaint(baseVs, {
                            uri: sc.uri,
                            range: expr.range,
                            expression: expr.rawText,
                            pathScope: { kind: 'all' },
                            kind: 'non_scalar_indexing',
                            role: 'reader',
                            reason
                        })
                        if (emitUnlinkedHere && (hasDynamic || staticTrail.length > 0)) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: hasDynamic,
                                path: staticTrail,
                                baseVersions: baseVs,
                                reason
                            })
                        }
                        const unkElem = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('agg_elem'),
                            uri: sc.uri,
                            range: expr.range,
                            originClass: 'aggregate_element',
                            inputVersions: baseVs,
                            reason
                        })
                        return new Set([unkElem])
                    }
                    case 'struct_literal': {
                        if (expr.shape === 'conversion') {
                            const convVs = expr.conversionArg != null ? evalExpr(expr.conversionArg, conditional, curEnv) : new Set<VersionId>()
                            const unkId = iterGraph.addNode({
                                kind: 'unknown',
                                id: iterGraph.allocId('struct_conv'),
                                uri: sc.uri,
                                range: expr.range,
                                originClass: convVs.size > 0 ? 'dependent_external_api' : 'opaque_expr',
                                inputVersions: convVs,
                                reason: expr.shapeReason ?? 'struct(expr) conversion.'
                            })
                            return new Set([unkId])
                        }

                        const fields = new Map<string, VersionSet>()
                        const fieldWrites = new Map<string, FieldPathOccurrence>()
                        const slId = iterGraph.allocId('sl')

                        for (const entry of expr.entries) {
                            const valVs = evalExpr(entry.value, conditional, curEnv)
                            if (!isValidMatlabFieldName(entry.key)) {
                                continue
                            }
                            fields.set(entry.key, valVs)
                            fieldWrites.set(entry.key, {
                                uri: sc.uri,
                                range: entry.keyRange,
                                expression: expr.rawText,
                                enclosingScope: sc.qualifiedName,
                                syntaxKind: 'struct_literal',
                                matchRole: 'exact',
                                conditional,
                                originLabel: `${sc.qualifiedName}#struct`
                            })
                        }
                        for (const dk of expr.dynamicKeyExprs) {
                            evalExpr(dk, conditional, curEnv)
                        }

                        iterGraph.addNode({
                            kind: 'struct_literal',
                            id: slId,
                            uri: sc.uri,
                            range: expr.range,
                            shape: expr.shape,
                            fields,
                            fieldWrites,
                            label: `${sc.qualifiedName}#struct@${expr.range.start.line + 1}`
                        })

                        // Register cursor sites directly on StructLiteralVersion.fields/fieldWrites (not synthetic WriteVersion!)
                        for (const entry of expr.entries) {
                            if (!isValidMatlabFieldName(entry.key)) {
                                continue
                            }
                            recordSiteIfTargetFile({
                                uri: sc.uri,
                                range: entry.keyRange,
                                rootVarName: '<struct>',
                                path: [entry.key],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'struct_key',
                                versions: new Set([slId])
                            })
                        }

                        if (expr.shape !== 'scalar') {
                            iterGraph.addTaint(new Set([slId]), {
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                pathScope: { kind: 'all' },
                                kind: 'non_scalar_indexing',
                                role: 'all',
                                reason: expr.shapeReason ?? 'struct(...) literal is not provably scalar.'
                            })
                        }
                        if (expr.dynamicKeyExprs.length > 0) {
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
                        const rootName = expr.base.kind === 'var'
                            ? expr.base.name
                            : (expr.base.kind === 'dotted_access' ? expr.base.rootName : '<expr>')
                        const isEnforcedNode = activeEnforcingIsfields?.has(expr) === true
                        if (expr.literalKeys != null) {
                            for (const lk of expr.literalKeys) {
                                // Skip legal MATLAB probes of impossible field names (e.g. "", "__proto__", "1bad")
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: lk.range,
                                    rootVarName: rootName,
                                    path: [lk.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'isfield_key',
                                    versions: baseVs
                                })
                                const accessIdx = iterAccesses.length
                                emitExistenceCheck(baseVs, [lk.key], rootName, lk.range, expr.rawText, conditional)
                                if (isEnforcedNode && isRecordable && activeEnforcedIndices != null && iterAccesses.length > accessIdx) {
                                    activeEnforcedIndices.push(accessIdx)
                                }
                            }
                        } else {
                            const subst = expr.keyVarName != null ? activeKeySubst?.get(expr.keyVarName) : undefined
                            if (subst != null) {
                                if (isValidMatlabFieldName(subst.key)) {
                                    if (helperContext == null) {
                                        recordSiteIfTargetFile({
                                            uri: sc.uri,
                                            range: subst.range,
                                            rootVarName: rootName,
                                            path: [subst.key],
                                            enclosingScope: sc.qualifiedName,
                                            scopeKey: sc.scopeKey,
                                            cursorKind: 'helper_key',
                                            versions: baseVs
                                        })
                                    }
                                    const accessIdx = iterAccesses.length
                                    emitExistenceCheck(baseVs, [subst.key], rootName, subst.range, expr.rawText, conditional)
                                    if (isEnforcedNode && isRecordable && activeEnforcedIndices != null && iterAccesses.length > accessIdx) {
                                        activeEnforcedIndices.push(accessIdx)
                                    }
                                }
                            } else if (expr.keyVarName != null && specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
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
                                    iterUnlinked.push({
                                        uri: sc.uri,
                                        range: expr.range,
                                        expression: expr.rawText,
                                        role: 'existence_check',
                                        isDynamic: true,
                                        path: [],
                                        baseVersions: baseVs,
                                        reason
                                    })
                                }
                            }
                        }
                        return new Set()
                    }
                    case 'fieldnames': {
                        const baseVs = evalExpr(expr.base, conditional, curEnv, true)
                        const reason = `fieldnames(...) introspection "${expr.rawText}".`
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
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'existence_check',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                reason
                            })
                        }
                        const namesId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('fieldnames_ret'),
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
                        const rootName = expr.base.kind === 'var'
                            ? expr.base.name
                            : (expr.base.kind === 'dotted_access' ? expr.base.rootName : '<expr>')
                        if (expr.literalKeys != null) {
                            let curVs = baseVs
                            for (const lk of expr.literalKeys) {
                                if (!isValidMatlabFieldName(lk.key)) {
                                    continue
                                }
                                // Cursor on rmfield key selects pre-kill `(prev, [key])`!
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: lk.range,
                                    rootVarName: rootName,
                                    path: [lk.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'rmfield_key',
                                    versions: curVs
                                })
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
                                if (isRecordable) {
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
                                }
                                curVs = new Set([killId])
                            }
                            return curVs
                        }
                        const subst = expr.keyVarName != null ? activeKeySubst?.get(expr.keyVarName) : undefined
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return baseVs
                            }
                            if (helperContext == null) {
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: subst.range,
                                    rootVarName: rootName,
                                    path: [subst.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'helper_key',
                                    versions: baseVs
                                })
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
                        if (expr.keyVarName != null && specializedKeyParamNames.has(expr.keyVarName) && hasParamDependency(baseVs)) {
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
                        let resolvedLiteralPath: KeyLiteralItem[] | undefined =
                            !expr.isDynamicOrIndexed && expr.literalPath != null && expr.literalPath.length > 0
                                ? [...expr.literalPath]
                                : undefined
                        let viaSubst = false
                        if (resolvedLiteralPath == null && activeKeySubst != null && keyArgExprs.length > 0) {
                            const substPath: KeyLiteralItem[] = []
                            let allResolved = true
                            for (const kArg of keyArgExprs) {
                                if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                                    substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                                } else if (kArg.kind === 'var') {
                                    const substItem = activeKeySubst.get(kArg.name)
                                    if (substItem != null) {
                                        substPath.push(substItem)
                                        viaSubst = true
                                    } else {
                                        allResolved = false
                                        break
                                    }
                                } else {
                                    allResolved = false
                                    break
                                }
                            }
                            if (allResolved && substPath.length > 0) {
                                resolvedLiteralPath = substPath
                            }
                        }

                        if (resolvedLiteralPath != null && resolvedLiteralPath.length > 0 && resolvedLiteralPath.every(k => isValidMatlabFieldName(k.key))) {
                            const path = resolvedLiteralPath.map(k => k.key)
                            const lastKey = resolvedLiteralPath[resolvedLiteralPath.length - 1]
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
                                rhs: valVs
                            })
                            if (!viaSubst || helperContext == null) {
                                for (let i = 0; i < resolvedLiteralPath.length; i++) {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: resolvedLiteralPath[i].range,
                                        rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                        path: path.slice(0, i + 1),
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: viaSubst ? 'helper_key' : 'write',
                                        versions: new Set([wrId])
                                    })
                                }
                            }
                            if (isRecordable) {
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
                            }
                            return new Set([wrId])
                        }
                        if (
                            isUnspecializedLocalHelper &&
                            keyArgExprs.length > 0 &&
                            keyArgExprs.every(kArg =>
                                (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) ||
                                (kArg.kind === 'var' && specializedKeyParamNames.has(kArg.name))
                            ) &&
                            hasParamDependency(baseVs)
                        ) {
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
                        const rootName = expr.base.kind === 'var' ? expr.base.name : '<expr>'

                        let resolvedLiteralPath: KeyLiteralItem[] | undefined =
                            !expr.isDynamicOrIndexed && expr.literalPath != null && expr.literalPath.length > 0
                                ? [...expr.literalPath]
                                : undefined
                        let viaSubst = false
                        if (resolvedLiteralPath == null && activeKeySubst != null && keyArgExprs.length > 0) {
                            const substPath: KeyLiteralItem[] = []
                            let allResolved = true
                            for (const kArg of keyArgExprs) {
                                if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                                    substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                                } else if (kArg.kind === 'var') {
                                    const substItem = activeKeySubst.get(kArg.name)
                                    if (substItem != null) {
                                        substPath.push(substItem)
                                        viaSubst = true
                                    } else {
                                        allResolved = false
                                        break
                                    }
                                } else {
                                    allResolved = false
                                    break
                                }
                            }
                            if (allResolved && substPath.length > 0) {
                                resolvedLiteralPath = substPath
                            }
                        }

                        if (resolvedLiteralPath != null && resolvedLiteralPath.length > 0 && resolvedLiteralPath.every(k => isValidMatlabFieldName(k.key))) {
                            const path = resolvedLiteralPath.map(k => k.key)
                            const lastKey = resolvedLiteralPath[resolvedLiteralPath.length - 1]
                            if (!viaSubst || helperContext == null) {
                                for (let i = 0; i < resolvedLiteralPath.length; i++) {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: resolvedLiteralPath[i].range,
                                        rootVarName: rootName,
                                        path: path.slice(0, i + 1),
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: viaSubst ? 'helper_key' : 'read',
                                        versions: baseVs
                                    })
                                }
                            }
                            emitRead(baseVs, path, rootName, lastKey.range, expr.rawText, viaSubst ? 'helper_read' : 'getfield_literal', conditional)
                            return iterGraph.projectVersions(baseVs, path, sc.uri, expr.range)
                        }
                        if (
                            isUnspecializedLocalHelper &&
                            keyArgExprs.length > 0 &&
                            keyArgExprs.every(kArg =>
                                (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) ||
                                (kArg.kind === 'var' && specializedKeyParamNames.has(kArg.name))
                            ) &&
                            hasParamDependency(baseVs)
                        ) {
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
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: expr.range,
                                expression: expr.rawText,
                                role: 'reader',
                                isDynamic: true,
                                path: [],
                                baseVersions: baseVs,
                                kind: 'dynamic_setfield_getfield',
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
                    case 'anonymous_func': {
                        // Capture free variables at handle-creation time and evaluate inline body reads!
                        const capturedSet = new Set<VersionId>()
                        for (const capVar of expr.capturedVars) {
                            const cv = curEnv.get(capVar)
                            if (cv != null) {
                                for (const id of cv) {
                                    capturedSet.add(id)
                                }
                            }
                        }
                        evalExpr(expr.bodyExpr, true, curEnv)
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
                        if (capturedSet.size > 0) {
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
                        for (const el of expr.elements) {
                            const ev = evalExpr(el, conditional, curEnv)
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
                            reason: 'Cell array literal.'
                        })
                        return new Set([cellId])
                    }
                    case 'short_circuit': {
                        for (let i = 0; i < expr.operands.length; i++) {
                            evalExpr(expr.operands[i], i === 0 ? conditional : true, curEnv)
                        }
                        return new Set()
                    }
                    case 'unary_not': {
                        evalExpr(expr.operand, conditional, curEnv)
                        return new Set()
                    }
                    case 'composite': {
                        const inputs = new Set<VersionId>()
                        for (const sub of expr.subExprs) {
                            const sv = evalExpr(sub, conditional, curEnv)
                            for (const id of sv) {
                                inputs.add(id)
                            }
                        }
                        if (expr.isProvenNonCellScalar && inputs.size === 0) {
                            return new Set()
                        }
                        const compId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('comp'),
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

            const evalCallExpr = (
                callExpr: Extract<FieldExpr, { kind: 'call' }>,
                conditional: boolean,
                curEnv: VarEnv,
                minOutputs: number
            ): VersionSet[] => {
                const argVersions: VersionSet[] = callExpr.args.map(a => evalExpr(a, conditional, curEnv))
                const resolved = preResolvedCalls.get(`${sc.scopeKey}|${callExpr.calleeName}`) ?? 'external'
                const outCount = Math.max(1, minOutputs)

                if (resolved === 'ambiguous') {
                    const allInputs = unionSets(...argVersions)
                    const reason = `Ambiguous call target "${callExpr.calleeName}" (conflicting imports).`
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
                            originClass: 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                    ]))
                }

                if (resolved === 'external') {
                    const lowerName = callExpr.calleeName.toLowerCase()
                    const allInputs = unionSets(...argVersions)

                    // Inline non-retroactive dynamic workspace mutations (`eval`/`evalc`/`evalin`/`assignin`/`run`)
                    if (
                        !sc.shadowedBuiltins.has(lowerName) &&
                        (lowerName === 'eval' || lowerName === 'evalc' || lowerName === 'evalin' || lowerName === 'assignin' || lowerName === 'run')
                    ) {
                        const firstArgLit = callExpr.args[0]?.kind === 'literal' && callExpr.args[0].scalarType === 'string'
                            ? callExpr.args[0].stringValue?.toLowerCase()
                            : undefined
                        const isBaseOnly = (lowerName === 'evalin' || lowerName === 'assignin') && firstArgLit === 'base'
                        const isCallerOrDynamic = (lowerName === 'evalin' || lowerName === 'assignin') && firstArgLit !== 'base'
                        const mutReason = `${lowerName}(...) executes or mutates dynamic workspace state.`
                        if (isBaseOnly) {
                            baseEvalMutated = true
                            scopeBaseEvalTainted.add(sc.scopeKey)
                            if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                                applyWorkspaceDynamicMutation(curEnv, callExpr.range, callExpr.rawText, mutReason, {
                                    onlyScriptOrGlobal: true,
                                    mayReadPreState: lowerName === 'evalin'
                                })
                            }
                        } else {
                            if (isCallerOrDynamic) {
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

                    // Harmless pure MATLAB scalar/validation builtins (e.g. `isstruct(cfg)`, `isscalar(cfg)`, `numel(x)`)
                    if (HARMLESS_PURE_EXTERNAL_BUILTINS.has(lowerName)) {
                        return Array.from({ length: outCount }, () => new Set())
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
                    if (
                        callExpr.calleeComponents.length === 2 &&
                        callExpr.calleeComponents[0].name === 'testCase' &&
                        /^(verify|assert|assume|fatalAssert)/.test(callExpr.calleeComponents[1].name)
                    ) {
                        return Array.from({ length: outCount }, () => new Set())
                    }

                    // Any external call receiving struct/unknown arguments -> dependent_external_api + unresolved_call_edge!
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
                const callSiteId = `${sc.scopeKey}@${callExpr.range.start.line}:${callExpr.range.start.character}->${callee.scopeKey}`

                // Cycle check
                if (callStack.has(callee.scopeKey)) {
                    recursiveCycleScopes.add(callee.scopeKey)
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
                if ((callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0) && specializationDepth < 1) {
                    const literalSubst = new Map<string, KeyLiteralItem>()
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
                                    const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${specializedOnly ? 's' : 'u'}|${describeVersionSetSig(iterGraph, argVersions[k])}`
                                    iterCallEdgeSigs.add(edgeSig)
                                    if (!prevCallEdgeSigs.has(edgeSig)) {
                                        changed = true
                                        dirtyScopes.add(callee.scopeKey)
                                    }
                                }
                            }
                        }

                        // Record cursor sites on the literal key argument(s) at the call site!
                        for (const kIdx of callee.keyParamIndices) {
                            const kArgExpr = callExpr.args[kIdx]
                            if (kArgExpr?.kind === 'literal' && kArgExpr.stringValue != null) {
                                // Bind cursor strictly to the uniquely proven struct parameter + prefix; never guess arg 0!
                                const targetSpec = callee.keyTargetSpecByKeyParam.get(kIdx)
                                if (targetSpec == null || targetSpec === 'ambiguous') {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: kArgExpr.innerRange ?? kArgExpr.range,
                                        rootVarName: '<expr>',
                                        path: [kArgExpr.stringValue],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'unsupported',
                                        versions: new Set(),
                                        unsupportedReason: `Helper key parameter in "${callee.qualifiedName}" targets multiple or non-parameter structs and cannot be uniquely bound at the call site.`
                                    })
                                    continue
                                }
                                const structArgIdx = targetSpec.paramIndex
                                const targetStructVs = argVersions[structArgIdx] ?? new Set<VersionId>()
                                const structArgExpr = callExpr.args[structArgIdx]
                                const rootVarName = structArgExpr?.kind === 'var'
                                    ? structArgExpr.name
                                    : (structArgExpr?.kind === 'dotted_access' ? structArgExpr.rootName : '<expr>')
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: kArgExpr.innerRange ?? kArgExpr.range,
                                    rootVarName,
                                    path: [...targetSpec.prefix, kArgExpr.stringValue],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'helper_key',
                                    versions: targetStructVs
                                })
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
                                if (targetSpec == null || targetSpec === 'ambiguous') {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: item.range,
                                        rootVarName: '<expr>',
                                        path: [item.key],
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'unsupported',
                                        versions: new Set(),
                                        unsupportedReason: `Helper key-list parameter in "${callee.qualifiedName}" targets multiple or non-parameter structs and cannot be uniquely bound at the call site.`
                                    })
                                    continue
                                }
                                const structArgIdx = targetSpec.paramIndex
                                const targetStructVs = argVersions[structArgIdx] ?? new Set<VersionId>()
                                const structArgExpr = callExpr.args[structArgIdx]
                                const rootVarName = structArgExpr?.kind === 'var'
                                    ? structArgExpr.name
                                    : (structArgExpr?.kind === 'dotted_access' ? structArgExpr.rootName : '<expr>')
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: item.range,
                                    rootVarName,
                                    path: [...targetSpec.prefix, item.key],
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'helper_key',
                                    versions: targetStructVs
                                })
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
                        if (specRes.callerEvalMutated) {
                            callerEvalMutated = true
                            scopeCallerEvalTainted.add(sc.scopeKey)
                            applyWorkspaceDynamicMutation(
                                curEnv,
                                callExpr.range,
                                callExpr.rawText,
                                `Callee "${callee.qualifiedName}" executes evalin/assignin('caller', ...).`,
                                { mayReadPreState: true }
                            )
                        }
                        if (specRes.baseEvalMutated) {
                            baseEvalMutated = true
                            scopeBaseEvalTainted.add(sc.scopeKey)
                            if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                                applyWorkspaceDynamicMutation(
                                    curEnv,
                                    callExpr.range,
                                    callExpr.rawText,
                                    `Callee "${callee.qualifiedName}" mutates the base workspace via evalin/assignin('base', ...).`,
                                    { onlyScriptOrGlobal: true, mayReadPreState: true }
                                )
                            }
                        }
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
                    if (callee.keyParamIndices.length > 0 || callee.keyListParamIndices.length > 0) {
                        if (!helperCalledUnspecialized.has(callee.scopeKey)) {
                            helperCalledUnspecialized.add(callee.scopeKey)
                            changed = true
                            dirtyScopes.add(callee.scopeKey)
                        }
                    }
                    for (let k = 0; k < Math.min(argVersions.length, callee.inputParams.length); k++) {
                        const pName = callee.inputParams[k]
                        if (pName != null && argVersions[k].size > 0) {
                            const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                            iterGraph.linkCallArgToParam(paramId, argVersions[k], conditional)
                            const edgeSig = `${callSiteId}|${k}|${conditional ? '1' : '0'}|${describeVersionSetSig(iterGraph, argVersions[k])}`
                            iterCallEdgeSigs.add(edgeSig)
                            if (!prevCallEdgeSigs.has(edgeSig)) {
                                changed = true
                                dirtyScopes.add(callee.scopeKey)
                            }
                        }
                    }
                }

                // Obtain callee's symbolic output summary in THIS iterGraph (memoized per scopeKey)
                // and instantiate specifically for THIS call site!
                let curCalleeSummary = currentIterSummaries.get(callee.scopeKey)
                if (curCalleeSummary == null) {
                    const nextStack = new Set(callStack)
                    nextStack.add(callee.scopeKey)
                    curCalleeSummary = evaluateScope(callee, null, null, null, null, nextStack, specializationDepth, false)
                    currentIterSummaries.set(callee.scopeKey, curCalleeSummary)
                }

                // Propagate caller-workspace and base-workspace eval/assignin mutations inline at this call point!
                const prevSummary = summaries.get(callee.scopeKey)
                if (callee.hasCallerWorkspaceMutation || prevSummary?.hasCallerEvalMutation === true || curCalleeSummary.callerEvalMutated) {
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
                if (callee.hasBaseWorkspaceMutation || prevSummary?.hasBaseEvalMutation === true || curCalleeSummary.baseEvalMutated) {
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
                return Array.from({ length: Math.max(outCount, curCalleeSummary.outputs.length) }, (_, r) => {
                    const symOut = curCalleeSummary?.outputs[r]
                    if (symOut == null || symOut.size === 0) {
                        return new Set()
                    }
                    const instantiated = iterGraph.instantiateForCallSite(
                        symOut,
                        callee.scopeKey,
                        argVersions,
                        callSiteId,
                        sc.uri,
                        callExpr.range,
                        new Map(),
                        (origMergeId, clonedMergeId, clonedDst, clonedSrc) => {
                            if (!isRecordable || isUnspecializedLocalHelper) {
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
                        }
                    )
                    if (instantiated.size === 0) {
                        return new Set()
                    }
                    const retId = iterGraph.addNode({
                        kind: 'call_return',
                        id: iterGraph.allocId('ret'),
                        callSiteId,
                        calleeScopeKey: callee.scopeKey,
                        outputIndex: r,
                        body: instantiated,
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

            const applyAssignTarget = (
                lhs: AssignLhsTarget,
                rhsVs: VersionSet,
                rawText: string,
                conditional: boolean,
                curEnv: VarEnv
            ): void => {
                switch (lhs.kind) {
                    case 'discard':
                        return
                    case 'var': {
                        if (rhsVs.size === 0) {
                            curEnv.delete(lhs.name)
                            recordStructCursorIfTargetFile({
                                uri: sc.uri,
                                range: lhs.range,
                                rootVarName: lhs.name,
                                prefixPath: [],
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'var_write',
                                versions: new Set()
                            })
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
                        curEnv.set(lhs.name, nextSet)
                        recordStructCursorIfTargetFile({
                            uri: sc.uri,
                            range: lhs.range,
                            rootVarName: lhs.name,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'var_write',
                            versions: nextSet
                        })
                        return
                    }
                    case 'dotted': {
                        let prevVs = curEnv.get(lhs.rootName) ?? new Set<VersionId>()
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
                            rhs: rhsVs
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
                        curEnv.set(lhs.rootName, nextSet)
                        recordStructCursorIfTargetFile({
                            uri: sc.uri,
                            range: lhs.componentRanges[0],
                            rootVarName: lhs.rootName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'dotted_root',
                            versions: nextSet
                        })
                        for (let i = 0; i < lhs.path.length; i++) {
                            const prefixPath = lhs.path.slice(0, i + 1)
                            recordSiteIfTargetFile({
                                uri: sc.uri,
                                range: lhs.componentRanges[i + 1],
                                rootVarName: lhs.rootName,
                                path: prefixPath,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'write',
                                versions: nextSet
                            })
                            recordStructCursorIfTargetFile({
                                uri: sc.uri,
                                range: lhs.componentRanges[i + 1],
                                rootVarName: lhs.rootName,
                                prefixPath,
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'dotted_segment',
                                versions: nextSet
                            })
                        }
                        if (isRecordable) {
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
                        }
                        return
                    }
                    case 'dynamic_field': {
                        const prevVs = curEnv.get(lhs.rootName) ?? new Set<VersionId>()
                        for (const te of lhs.trailingExprs ?? []) {
                            evalExpr(te, conditional, curEnv)
                        }
                        const subst = lhs.keyVarName != null && lhs.hasTrailingDynamicOrIndex !== true ? activeKeySubst?.get(lhs.keyVarName) : undefined
                        if (subst != null) {
                            if (!isValidMatlabFieldName(subst.key)) {
                                return
                            }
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
                                rhs: rhsVs
                            })
                            if (helperContext == null) {
                                recordSiteIfTargetFile({
                                    uri: sc.uri,
                                    range: subst.range,
                                    rootVarName: lhs.rootName,
                                    path: fullPath,
                                    enclosingScope: sc.qualifiedName,
                                    scopeKey: sc.scopeKey,
                                    cursorKind: 'helper_key',
                                    versions: new Set([wrId])
                                })
                            }
                            curEnv.set(lhs.rootName, new Set([wrId]))
                            return
                        }
                        if (lhs.keyVarName != null && specializedKeyParamNames.has(lhs.keyVarName) && hasParamDependency(prevVs)) {
                            return
                        }
                        evalExpr(lhs.keyExpr, conditional, curEnv)
                        recordSiteIfTargetFile({
                            uri: sc.uri,
                            range: lhs.keyRange,
                            rootVarName: lhs.rootName,
                            path: lhs.staticPrefix,
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'unsupported',
                            versions: prevVs,
                            unsupportedReason: `Dynamic field write "${lhs.rawText}" cannot be statically targeted.`
                        })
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
                        curEnv.set(lhs.rootName, new Set([dynWr]))
                        if (emitUnlinkedHere) {
                            iterUnlinked.push({
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
                                role: 'producer',
                                isDynamic: true,
                                path: lhs.staticPrefix,
                                baseVersions: prevVs,
                                reason
                            })
                        }
                        return
                    }
                    case 'indexed': {
                        for (const idx of lhs.indexExprs) {
                            evalExpr(idx, conditional, curEnv)
                        }
                        const prevVs = curEnv.get(lhs.rootName) ?? new Set<VersionId>()
                        const shortRaw = rawText.replace(/\s+/g, ' ').trim()
                        const boundedRaw = shortRaw.length > 100 ? `${shortRaw.slice(0, 97)}...` : shortRaw
                        const reason = `Indexed aggregate write "${boundedRaw}".`
                        const aggInputs = unionSets(prevVs, rhsVs)
                        // Escaping `c` into `badCfgs{end + 1} = c`: keep rhsVs connected via aggregate_element!
                        const aggId = iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('agg_wr'),
                            uri: sc.uri,
                            range: lhs.range,
                            originClass: 'aggregate_element',
                            inputVersions: aggInputs,
                            reason
                        })
                        if (rhsVs.size > 0) {
                            iterGraph.addTaint(rhsVs, {
                                uri: sc.uri,
                                range: lhs.range,
                                expression: rawText,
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
                        curEnv.set(lhs.rootName, new Set([aggId]))
                        break
                    }
                    case 'unsupported':
                        break
                }
            }

            const hasParamDependency = (vs: VersionSet, seen: Set<VersionId> = new Set()): boolean => {
                for (const id of vs) {
                    if (seen.has(id)) {
                        continue
                    }
                    seen.add(id)
                    const node = iterGraph.nodes.get(id)
                    if (node == null) {
                        continue
                    }
                    switch (node.kind) {
                        case 'param':
                            return true
                        case 'copy':
                            if (hasParamDependency(node.from, seen)) {
                                return true
                            }
                            break
                        case 'project':
                        case 'dynamic_project':
                            if (hasParamDependency(node.base, seen)) {
                                return true
                            }
                            break
                        case 'write':
                            if (hasParamDependency(node.prev, seen) || hasParamDependency(node.rhs, seen)) {
                                return true
                            }
                            break
                        case 'kill':
                        case 'dynamic_kill':
                            if (hasParamDependency(node.prev, seen)) {
                                return true
                            }
                            break
                        case 'dynamic_write':
                            if (hasParamDependency(node.prev, seen) || hasParamDependency(node.sourceVersions, seen)) {
                                return true
                            }
                            break
                        case 'struct_literal':
                            for (const fv of node.fields.values()) {
                                if (hasParamDependency(fv, seen)) {
                                    return true
                                }
                            }
                            break
                        case 'call_return':
                            if (hasParamDependency(node.body, seen)) {
                                return true
                            }
                            break
                        case 'branch_join':
                            if (node.branches.some(br => hasParamDependency(br, seen))) {
                                return true
                            }
                            break
                        case 'merge':
                            if (hasParamDependency(node.dst, seen) || hasParamDependency(node.src, seen)) {
                                return true
                            }
                            break
                        case 'persistent':
                            if (node.mode === 'mutated' || hasParamDependency(node.init, seen)) {
                                return true
                            }
                            break
                        case 'unknown':
                            if (node.originClass !== 'independent_external_api' && hasParamDependency(node.inputVersions, seen)) {
                                return true
                            }
                            break
                    }
                }
                return false
            }

            const computeEnvVarSig = (vs: VersionSet | undefined): { readonly sig: string, readonly truncated: boolean } => {
                if (vs == null || vs.size === 0) {
                    return { sig: '', truncated: false }
                }
                let truncated = false
                const nodeMemo = new Map<string, string>()
                const walkSig = (s: VersionSet, d: number): string => {
                    if (s.size === 0) {
                        return ''
                    }
                    if (d > 5) {
                        truncated = true
                        return '#TRUNC'
                    }
                    const parts: string[] = []
                    for (const id of s) {
                        const mKey = `${id}|${d}`
                        const cached = nodeMemo.get(mKey)
                        if (cached != null) {
                            if (cached.length > 0) {
                                parts.push(cached)
                            }
                            continue
                        }
                        const n = iterGraph.nodes.get(id)
                        if (n == null) {
                            continue
                        }
                        nodeMemo.set(mKey, '')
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
                                sig = `u:${n.originClass}`
                                break
                        }
                        nodeMemo.set(mKey, sig)
                        if (sig.length > 0) {
                            parts.push(sig)
                        }
                    }
                    return Array.from(new Set(parts)).sort().join(';')
                }
                return { sig: walkSig(vs, 0), truncated }
            }

            const execStmts = (
                stmts: readonly FieldStmt[],
                startEnv: VarEnv,
                conditional: boolean,
                captureThrowPoints = false
            ): ExecResult => {
                let curEnv = startEnv
                let effConditional = conditional
                let sawNormalReturn = false
                const breakEnvs: VarEnv[] = []
                const continueEnvs: VarEnv[] = []
                const throwEnvs: VarEnv[] = []
                const outputParamSet = new Set(sc.outputParams.filter((o): o is string => o != null))
                const keyListParamNames = new Set(
                    sc.keyListParamIndices
                        .map(idx => sc.inputParams[idx])
                        .filter((n): n is string => n != null)
                )

                for (let stmtIdx = 0; stmtIdx < stmts.length; stmtIdx++) {
                    const stmt = stmts[stmtIdx]
                    if (captureThrowPoints) {
                        throwEnvs.push(cloneEnv(curEnv))
                    }
                    switch (stmt.kind) {
                        case 'return': {
                            attachScopeTaints(curEnv)
                            returnExitEnvs.push(cloneEnv(curEnv))
                            return {
                                env: curEnv,
                                canFallThrough: false,
                                hasNormalReturn: true,
                                allPathsThrow: false,
                                breakEnvs,
                                continueEnvs,
                                throwEnvs
                            }
                        }
                        case 'break': {
                            breakEnvs.push(cloneEnv(curEnv))
                            return {
                                env: curEnv,
                                canFallThrough: false,
                                hasNormalReturn: sawNormalReturn,
                                allPathsThrow: false,
                                breakEnvs,
                                continueEnvs,
                                throwEnvs
                            }
                        }
                        case 'continue': {
                            continueEnvs.push(cloneEnv(curEnv))
                            return {
                                env: curEnv,
                                canFallThrough: false,
                                hasNormalReturn: sawNormalReturn,
                                allPathsThrow: false,
                                breakEnvs,
                                continueEnvs,
                                throwEnvs
                            }
                        }
                        case 'clear': {
                            if (stmt.targets === 'all') {
                                applyWorkspaceDynamicMutation(
                                    curEnv,
                                    stmt.range,
                                    stmt.rawText,
                                    `Bare "${stmt.rawText}" clears workspace variables.`,
                                    { mayReadPreState: false }
                                )
                            } else {
                                for (const v of stmt.targets) {
                                    curEnv.delete(v)
                                }
                            }
                            break
                        }
                        case 'bare_load': {
                            applyWorkspaceDynamicMutation(
                                curEnv,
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
                            evalExpr(stmt.expr, effConditional, curEnv)
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.expr)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return {
                                    env: curEnv,
                                    canFallThrough: false,
                                    hasNormalReturn: sawNormalReturn,
                                    allPathsThrow: !sawNormalReturn && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    breakEnvs,
                                    continueEnvs,
                                    throwEnvs
                                }
                            }
                            break
                        }
                        case 'assign': {
                            const rhsVs = evalExpr(stmt.rhs, effConditional, curEnv)
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return {
                                    env: curEnv,
                                    canFallThrough: false,
                                    hasNormalReturn: sawNormalReturn,
                                    allPathsThrow: !sawNormalReturn && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    breakEnvs,
                                    continueEnvs,
                                    throwEnvs
                                }
                            }
                            applyAssignTarget(stmt.lhs, rhsVs, stmt.rawText, effConditional, curEnv)
                            break
                        }
                        case 'multi_assign': {
                            let outs: VersionSet[]
                            if (stmt.rhs.kind === 'call') {
                                outs = evalCallExpr(stmt.rhs, effConditional, curEnv, stmt.targets.length)
                            } else {
                                const single = evalExpr(stmt.rhs, effConditional, curEnv)
                                outs = [single]
                            }
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return {
                                    env: curEnv,
                                    canFallThrough: false,
                                    hasNormalReturn: sawNormalReturn,
                                    allPathsThrow: !sawNormalReturn && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    breakEnvs,
                                    continueEnvs,
                                    throwEnvs
                                }
                            }
                            for (let i = 0; i < stmt.targets.length; i++) {
                                applyAssignTarget(stmt.targets[i], outs[i] ?? new Set(), stmt.rawText, effConditional, curEnv)
                            }
                            break
                        }
                        case 'struct_merge': {
                            if (stmt.requiredBuiltins.some(b => isBuiltinShadowedInWorkspace(sc, b))) {
                                const fbRes = execStmts(stmt.fallbackStmts, curEnv, effConditional, captureThrowPoints)
                                curEnv = fbRes.env
                                breakEnvs.push(...fbRes.breakEnvs)
                                continueEnvs.push(...fbRes.continueEnvs)
                                throwEnvs.push(...fbRes.throwEnvs)
                                if (!fbRes.canFallThrough) {
                                    return {
                                        env: curEnv,
                                        canFallThrough: false,
                                        hasNormalReturn: sawNormalReturn || fbRes.hasNormalReturn,
                                        allPathsThrow: !sawNormalReturn && fbRes.allPathsThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                        breakEnvs,
                                        continueEnvs,
                                        throwEnvs
                                    }
                                }
                                if (fbRes.hasNormalReturn) {
                                    sawNormalReturn = true
                                    effConditional = true
                                }
                                if (fbRes.breakEnvs.length > 0 || fbRes.continueEnvs.length > 0) {
                                    effConditional = true
                                }
                                break
                            }
                            const dstVs = curEnv.get(stmt.dstVar) ?? new Set<VersionId>()
                            const srcVs = evalExpr(stmt.srcExpr, effConditional, curEnv, true)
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
                            curEnv.set(stmt.dstVar, new Set([mergeId]))
                            if (isRecordable && !isUnspecializedLocalHelper) {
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
                                    conditional: effConditional,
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
                                evalExpr(stmt.switchExpr, effConditional, curEnv)
                            }
                            // Special handling: shared persistent init-once guard (`if isempty(expected) ... end`)
                            if (
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise &&
                                stmt.branches[0].isEmptyPersistentGuard != null &&
                                sc.persistentClassifications.get(stmt.branches[0].isEmptyPersistentGuard)?.mode === 'init_once'
                            ) {
                                const initEnv = cloneEnv(curEnv)
                                const initRes = execStmts(stmt.branches[0].body, initEnv, false, captureThrowPoints)
                                throwEnvs.push(...initRes.throwEnvs)
                                for (const [pName, cls] of sc.persistentClassifications.entries()) {
                                    if (cls.mode === 'init_once' && cls.guardVar === stmt.branches[0].isEmptyPersistentGuard) {
                                        const initVal = initRes.env.get(pName)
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
                                            curEnv.set(pName, new Set([pNode]))
                                        }
                                    }
                                }
                                break
                            }

                            const liveBranchEnvs: VarEnv[] = []
                            let allTerminated = stmt.hasElseOrOtherwise && stmt.branches.length > 0
                            let allBranchesThrow = stmt.hasElseOrOtherwise && stmt.branches.length > 0
                            let branchHadNormalReturn = false
                            let branchHadBreakOrContinue = false
                            const isSingleUncondIf =
                                !effConditional &&
                                stmt.branchKind === 'if' &&
                                stmt.branches.length === 1 &&
                                !stmt.hasElseOrOtherwise

                            for (let brIdx = 0; brIdx < stmt.branches.length; brIdx++) {
                                const br = stmt.branches[brIdx]
                                const brEnv = cloneEnv(curEnv)
                                const condEvalConditional = stmt.branchKind === 'if' && brIdx === 0 ? effConditional : true
                                const enforcedCandidateIndices: number[] = []

                                if (br.condExpr != null) {
                                    if (isSingleUncondIf && brIdx === 0) {
                                        const enforcingNodes = new Set<FieldExpr>()
                                        collectEnforcingIsfieldNodes(br.condExpr, activeKeySubst, enforcingNodes, false)
                                        const prevEnforcing = activeEnforcingIsfields
                                        const prevIndices = activeEnforcedIndices
                                        activeEnforcingIsfields = enforcingNodes.size > 0 ? enforcingNodes : null
                                        activeEnforcedIndices = enforcedCandidateIndices
                                        try {
                                            evalExpr(br.condExpr, condEvalConditional, brEnv)
                                        } finally {
                                            activeEnforcingIsfields = prevEnforcing
                                            activeEnforcedIndices = prevIndices
                                        }
                                    } else {
                                        evalExpr(br.condExpr, condEvalConditional, brEnv)
                                    }
                                }
                                const brRes = execStmts(br.body, brEnv, true, captureThrowPoints)
                                breakEnvs.push(...brRes.breakEnvs)
                                continueEnvs.push(...brRes.continueEnvs)
                                throwEnvs.push(...brRes.throwEnvs)
                                if (brRes.hasNormalReturn) {
                                    branchHadNormalReturn = true
                                }
                                if (brRes.breakEnvs.length > 0 || brRes.continueEnvs.length > 0) {
                                    branchHadBreakOrContinue = true
                                }
                                const brStrictlyThrows =
                                    brRes.allPathsThrow &&
                                    !brRes.canFallThrough &&
                                    !brRes.hasNormalReturn &&
                                    brRes.breakEnvs.length === 0 &&
                                    brRes.continueEnvs.length === 0
                                if (isSingleUncondIf && brIdx === 0 && brStrictlyThrows && enforcedCandidateIndices.length > 0) {
                                    for (const idx of enforcedCandidateIndices) {
                                        const prevAcc = iterAccesses[idx]
                                        if (prevAcc != null) {
                                            iterAccesses[idx] = { ...prevAcc, enforcesPresence: true }
                                        }
                                    }
                                }
                                if (!brStrictlyThrows) {
                                    allBranchesThrow = false
                                }
                                if (brRes.canFallThrough) {
                                    allTerminated = false
                                    liveBranchEnvs.push(brRes.env)
                                }
                            }
                            if (!stmt.hasElseOrOtherwise) {
                                // Implicit fallthrough when condition is false
                                liveBranchEnvs.push(cloneEnv(curEnv))
                                allTerminated = false
                                allBranchesThrow = false
                            }
                            if (allTerminated) {
                                return {
                                    env: curEnv,
                                    canFallThrough: false,
                                    hasNormalReturn: sawNormalReturn || branchHadNormalReturn,
                                    allPathsThrow: !sawNormalReturn && allBranchesThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    breakEnvs,
                                    continueEnvs,
                                    throwEnvs
                                }
                            }
                            if (branchHadNormalReturn) {
                                sawNormalReturn = true
                                effConditional = true
                            }
                            if (branchHadBreakOrContinue) {
                                effConditional = true
                            }
                            curEnv = joinEnvs(liveBranchEnvs, iterGraph)
                            break
                        }
                        case 'loop': {
                            // Evaluate iterable/condition under effConditional (not hardcoded true)
                            if (stmt.iterOrCondExpr != null) {
                                evalExpr(stmt.iterOrCondExpr, effConditional, curEnv)
                            }

                            // Check row-only non-empty static string-array `for`-loop unrolling!
                            let staticKeys: readonly KeyLiteralItem[] | null = null
                            if (
                                stmt.loopKind === 'for' &&
                                stmt.isParfor !== true &&
                                stmt.loopVar != null &&
                                stmt.iterOrCondExpr != null
                            ) {
                                const directList = parseStaticRowStringArrayLiterals(stmt.iterOrCondExpr)
                                if (directList != null) {
                                    staticKeys = directList
                                } else if (stmt.iterOrCondExpr.kind === 'var' && keyListSubst != null) {
                                    staticKeys = keyListSubst.get(stmt.iterOrCondExpr.name) ?? null
                                }
                            }

                            let canUnroll = false
                            let unrollBudgetExceeded = false
                            let safeAlias: { readonly aliasVar: string, readonly assignStmtIdx: number, readonly builtinName: 'char' | 'string' } | null = null
                            if (staticKeys != null && staticKeys.length >= 1 && stmt.loopVar != null) {
                                const bodyWritten = new Set<string>()
                                collectWrittenVarsInStmts(stmt.body, bodyWritten)
                                const laterMentions = new Set<string>()
                                collectVarMentionsInStmts(stmts.slice(stmtIdx + 1), laterMentions)
                                if (
                                    !bodyWritten.has(stmt.loopVar) &&
                                    !sc.nestedMutatedVars.has(stmt.loopVar) &&
                                    !sc.persistentVars.has(stmt.loopVar) &&
                                    !sc.globalVars.has(stmt.loopVar) &&
                                    !outputParamSet.has(stmt.loopVar) &&
                                    !laterMentions.has(stmt.loopVar)
                                ) {
                                    if (
                                        scopeUnrollSteps >= MAX_SCOPE_UNROLL_STEPS ||
                                        iterUnrollSteps >= MAX_WORKSPACE_UNROLL_STEPS
                                    ) {
                                        unrollBudgetExceeded = true
                                    } else {
                                        canUnroll = true
                                        safeAlias = findSafeLoopKeyAlias(stmt.body, stmt.loopVar, {
                                            shadowedBuiltins: sc.shadowedBuiltins,
                                            hasWildcardImport: sc.hasWildcardImport,
                                            nestedMutatedVars: sc.nestedMutatedVars,
                                            persistentVars: sc.persistentVars,
                                            globalVars: sc.globalVars,
                                            outputParams: sc.outputParams,
                                            laterMentionedVars: laterMentions
                                        })
                                        if (safeAlias != null && isBuiltinShadowedInWorkspace(sc, safeAlias.builtinName)) {
                                            safeAlias = null
                                        }
                                    }
                                }
                            }

                            if (canUnroll && staticKeys != null && stmt.loopVar != null) {
                                let iterEnv = cloneEnv(curEnv)
                                let iterConditional = effConditional
                                const unrollBreakEnvs: VarEnv[] = []
                                let unrollHadNormalReturn = false
                                let stoppedByThrow = false
                                let stoppedByReturn = false
                                let loopCanFallThrough = true
                                let abortedByBudget = false

                                for (let kIdx = 0; kIdx < staticKeys.length; kIdx++) {
                                    if (
                                        scopeUnrollSteps >= MAX_SCOPE_UNROLL_STEPS ||
                                        iterUnrollSteps >= MAX_WORKSPACE_UNROLL_STEPS
                                    ) {
                                        abortedByBudget = true
                                        unrollBudgetExceeded = true
                                        break
                                    }
                                    scopeUnrollSteps += 1
                                    iterUnrollSteps += 1
                                    const keyItem = staticKeys[kIdx]
                                    const iterMap = new Map<string, KeyLiteralItem>(activeKeySubst ?? [])
                                    iterMap.set(stmt.loopVar, keyItem)
                                    if (safeAlias != null) {
                                        iterMap.set(safeAlias.aliasVar, keyItem)
                                    }
                                    const bodyStart = cloneEnv(iterEnv)
                                    bodyStart.delete(stmt.loopVar)
                                    if (safeAlias != null) {
                                        bodyStart.delete(safeAlias.aliasVar)
                                    }
                                    const prevKeySubst = activeKeySubst
                                    activeKeySubst = iterMap
                                    let iterRes: ExecResult
                                    try {
                                        iterRes = execStmts(stmt.body, bodyStart, iterConditional, captureThrowPoints)
                                    } finally {
                                        activeKeySubst = prevKeySubst
                                    }
                                    throwEnvs.push(...iterRes.throwEnvs)
                                    unrollBreakEnvs.push(...iterRes.breakEnvs)
                                    if (iterRes.hasNormalReturn) {
                                        unrollHadNormalReturn = true
                                        iterConditional = true
                                    }
                                    if (iterRes.breakEnvs.length > 0) {
                                        iterConditional = true
                                    }
                                    const nextIterEntries: VarEnv[] = [...iterRes.continueEnvs]
                                    if (iterRes.canFallThrough) {
                                        nextIterEntries.push(iterRes.env)
                                    }
                                    if (nextIterEntries.length === 0) {
                                        loopCanFallThrough = false
                                        if (iterRes.breakEnvs.length === 0) {
                                            if (iterRes.allPathsThrow && !iterRes.hasNormalReturn) {
                                                stoppedByThrow = true
                                            } else if (iterRes.hasNormalReturn) {
                                                stoppedByReturn = true
                                            }
                                        }
                                        break
                                    }
                                    iterEnv = joinEnvs(nextIterEntries, iterGraph)
                                }

                                if (!abortedByBudget) {
                                    const exitEnvs: VarEnv[] = [...unrollBreakEnvs]
                                    if (loopCanFallThrough) {
                                        exitEnvs.push(iterEnv)
                                    }
                                    for (const ex of exitEnvs) {
                                        ex.delete(stmt.loopVar)
                                        if (safeAlias != null) {
                                            ex.delete(safeAlias.aliasVar)
                                        }
                                    }
                                    if (exitEnvs.length === 0) {
                                        return {
                                            env: curEnv,
                                            canFallThrough: false,
                                            hasNormalReturn: sawNormalReturn || unrollHadNormalReturn || stoppedByReturn,
                                            allPathsThrow: !sawNormalReturn && !unrollHadNormalReturn && stoppedByThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                            breakEnvs,
                                            continueEnvs,
                                            throwEnvs
                                        }
                                    }
                                    curEnv = joinEnvs(exitEnvs, iterGraph)
                                    if (unrollHadNormalReturn) {
                                        sawNormalReturn = true
                                        effConditional = true
                                    }
                                    break
                                }
                                // Budget exhausted mid-unroll: merge partial progress with pre-loop state and fall back to conservative loop!
                                curEnv = joinEnvs([curEnv, iterEnv, ...unrollBreakEnvs], iterGraph)
                                if (unrollHadNormalReturn) {
                                    sawNormalReturn = true
                                    effConditional = true
                                }
                            }

                            // During unspecialized symbolic pass of a keyList helper (e.g. resolveNumericAxis),
                            // avoid tainting symbolic struct params from the loop variable / safe alias.
                            const tempSpecKeyVars: string[] = []
                            if (
                                isUnspecializedLocalHelper &&
                                stmt.loopKind === 'for' &&
                                stmt.isParfor !== true &&
                                stmt.loopVar != null &&
                                stmt.iterOrCondExpr?.kind === 'var' &&
                                keyListParamNames.has(stmt.iterOrCondExpr.name)
                            ) {
                                if (!specializedKeyParamNames.has(stmt.loopVar)) {
                                    specializedKeyParamNames.add(stmt.loopVar)
                                    tempSpecKeyVars.push(stmt.loopVar)
                                }
                                const laterMentions = new Set<string>()
                                collectVarMentionsInStmts(stmts.slice(stmtIdx + 1), laterMentions)
                                const unspecAlias = findSafeLoopKeyAlias(stmt.body, stmt.loopVar, {
                                    shadowedBuiltins: sc.shadowedBuiltins,
                                    hasWildcardImport: sc.hasWildcardImport,
                                    nestedMutatedVars: sc.nestedMutatedVars,
                                    persistentVars: sc.persistentVars,
                                    globalVars: sc.globalVars,
                                    outputParams: sc.outputParams,
                                    laterMentionedVars: laterMentions
                                })
                                if (
                                    unspecAlias != null &&
                                    !isBuiltinShadowedInWorkspace(sc, unspecAlias.builtinName) &&
                                    !specializedKeyParamNames.has(unspecAlias.aliasVar)
                                ) {
                                    specializedKeyParamNames.add(unspecAlias.aliasVar)
                                    tempSpecKeyVars.push(unspecAlias.aliasVar)
                                }
                            }

                            // Bounded fixed-point iteration over loop-carried environments with break/continue separation!
                            const MAX_LOOP_ITERS = (unrollBudgetExceeded || scopeLoopIters >= MAX_SCOPE_LOOP_ITERS) ? 1 : 4
                            const preLoopEnv = cloneEnv(curEnv)
                            let loopEntry = cloneEnv(curEnv)
                            const loopBreakEnvs: VarEnv[] = []
                            const loopExitCandidates: VarEnv[] = [preLoopEnv]
                            let loopConverged = false
                            let loopHadNormalReturn = false

                            try {
                                for (let lIter = 0; lIter < MAX_LOOP_ITERS; lIter++) {
                                    scopeLoopIters += 1
                                    const bodyStart = cloneEnv(loopEntry)
                                    if (stmt.loopVar != null) {
                                        bodyStart.delete(stmt.loopVar)
                                    }
                                    const bodyRes = execStmts(stmt.body, bodyStart, true, captureThrowPoints)
                                    throwEnvs.push(...bodyRes.throwEnvs)
                                    loopBreakEnvs.push(...bodyRes.breakEnvs)
                                    if (bodyRes.hasNormalReturn) {
                                        loopHadNormalReturn = true
                                    }

                                    const backEdges: VarEnv[] = [...bodyRes.continueEnvs]
                                    for (const ce of bodyRes.continueEnvs) {
                                        loopExitCandidates.push(ce)
                                    }
                                    if (bodyRes.canFallThrough) {
                                        backEdges.push(bodyRes.env)
                                        loopExitCandidates.push(bodyRes.env)
                                    }
                                    if (backEdges.length === 0) {
                                        loopConverged = true
                                        break
                                    }
                                    const nextEntry = joinEnvs([preLoopEnv, ...backEdges], iterGraph)

                                    if (unrollBudgetExceeded || scopeLoopIters >= MAX_SCOPE_LOOP_ITERS) {
                                        loopEntry = nextEntry
                                        break
                                    }

                                    // Check structural convergence across all variables in nextEntry
                                    let envChanged = false
                                    let hitDepthCap = false
                                    const allVars = new Set<string>([...loopEntry.keys(), ...nextEntry.keys()])
                                    for (const v of allVars) {
                                        const sPrev = computeEnvVarSig(loopEntry.get(v))
                                        const sNext = computeEnvVarSig(nextEntry.get(v))
                                        if (sNext.truncated) {
                                            hitDepthCap = true
                                        }
                                        if (sPrev.sig !== sNext.sig) {
                                            envChanged = true
                                        }
                                    }
                                    loopEntry = nextEntry
                                    if (!envChanged && !hitDepthCap) {
                                        loopConverged = true
                                        break
                                    }
                                }
                            } finally {
                                for (const tv of tempSpecKeyVars) {
                                    specializedKeyParamNames.delete(tv)
                                }
                            }

                            const allLoopExits = [...loopExitCandidates, ...loopBreakEnvs]
                            curEnv = joinEnvs(allLoopExits, iterGraph)

                            if (loopHadNormalReturn) {
                                sawNormalReturn = true
                                effConditional = true
                            }

                            if (unrollBudgetExceeded) {
                                const touchedVars = new Set<string>()
                                collectVarMentionsInStmts(stmt.body, touchedVars)
                                collectWrittenVarsInStmts(stmt.body, touchedVars)
                                const budgetReason = `Static loop unrolling exceeded aggregate budget (${MAX_SCOPE_UNROLL_STEPS} per scope / ${MAX_WORKSPACE_UNROLL_STEPS} per workspace pass); fell back to conservative loop analysis.`
                                for (const v of touchedVars) {
                                    const vs = unionSets(preLoopEnv.get(v) ?? new Set<VersionId>(), curEnv.get(v) ?? new Set<VersionId>())
                                    if (vs.size > 0) {
                                        iterGraph.addTaint(vs, {
                                            uri: sc.uri,
                                            range: stmt.range,
                                            expression: v,
                                            pathScope: { kind: 'all' },
                                            kind: 'loop_carried_taint',
                                            role: 'all',
                                            reason: budgetReason
                                        })
                                    }
                                }
                            }

                            if (!loopConverged) {
                                // Attach loop_carried_taint to every variable whose state changed across loop iterations!
                                const allVars = new Set<string>([...preLoopEnv.keys(), ...curEnv.keys()])
                                for (const v of allVars) {
                                    const preSig = computeEnvVarSig(preLoopEnv.get(v)).sig
                                    const postSig = computeEnvVarSig(curEnv.get(v)).sig
                                    if (preSig !== postSig) {
                                        const vs = curEnv.get(v)
                                        if (vs != null && vs.size > 0) {
                                            iterGraph.addTaint(vs, {
                                                uri: sc.uri,
                                                range: stmt.range,
                                                expression: v,
                                                pathScope: { kind: 'all' },
                                                kind: 'loop_carried_taint',
                                                role: 'all',
                                                reason: `Loop-carried struct value "${v}" did not converge within ${MAX_LOOP_ITERS} iterations.`
                                            })
                                        }
                                    }
                                }
                            }
                            break
                        }
                        case 'try_catch': {
                            const preTry = cloneEnv(curEnv)
                            const tryRes = execStmts(stmt.tryBody, cloneEnv(curEnv), true, true)
                            const exitEnvs: VarEnv[] = []
                            let tryCatchHadNormalReturn = tryRes.hasNormalReturn
                            let tryCatchHadBreakOrContinue = tryRes.breakEnvs.length > 0 || tryRes.continueEnvs.length > 0
                            let tryCatchAllThrow = false
                            breakEnvs.push(...tryRes.breakEnvs)
                            continueEnvs.push(...tryRes.continueEnvs)
                            if (tryRes.canFallThrough) {
                                exitEnvs.push(tryRes.env)
                            }
                            if (stmt.catchBody != null) {
                                const catchEntrySources: VarEnv[] = [preTry, ...tryRes.throwEnvs]
                                if (tryRes.canFallThrough) {
                                    catchEntrySources.push(tryRes.env)
                                }
                                const catchEntry = joinEnvs(catchEntrySources, iterGraph)
                                // Flag variables with multiple distinct throw-point versions in try/catch when ordering may be ambiguous
                                for (const [vName, vs] of catchEntry.entries()) {
                                    const distinctSigs = new Set(
                                        catchEntrySources.map(e => computeEnvVarSig(e.get(vName)).sig).filter(s => s.length > 0)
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
                                if (stmt.catchVar != null) {
                                    catchEntry.delete(stmt.catchVar)
                                }
                                const catchRes = execStmts(stmt.catchBody, catchEntry, true, captureThrowPoints)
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
                            } else {
                                throwEnvs.push(...tryRes.throwEnvs)
                            }
                            if (exitEnvs.length === 0) {
                                return {
                                    env: curEnv,
                                    canFallThrough: false,
                                    hasNormalReturn: sawNormalReturn || tryCatchHadNormalReturn,
                                    allPathsThrow: !sawNormalReturn && tryCatchAllThrow && breakEnvs.length === 0 && continueEnvs.length === 0,
                                    breakEnvs,
                                    continueEnvs,
                                    throwEnvs
                                }
                            }
                            if (tryCatchHadNormalReturn) {
                                sawNormalReturn = true
                                effConditional = true
                            }
                            if (tryCatchHadBreakOrContinue) {
                                effConditional = true
                            }
                            curEnv = joinEnvs(exitEnvs, iterGraph)
                            break
                        }
                    }
                }
                return {
                    env: curEnv,
                    canFallThrough: true,
                    hasNormalReturn: sawNormalReturn,
                    allPathsThrow: false,
                    breakEnvs,
                    continueEnvs,
                    throwEnvs
                }
            }

            const finalRes = execStmts(sc.statements, env, helperContext != null ? callSiteConditional : false)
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
                const outVs = mergedExit.get(outName) ?? new Set<VersionId>()
                if (outRange != null) {
                    if (returnExitEnvs.length === 0) {
                        recordStructCursorIfTargetFile({
                            uri: sc.uri,
                            range: outRange,
                            rootVarName: outName,
                            prefixPath: [],
                            enclosingScope: sc.qualifiedName,
                            scopeKey: sc.scopeKey,
                            cursorKind: 'unsupported',
                            versions: new Set(),
                            unsupportedReason: `Function "${sc.qualifiedName}" never returns normally (always throws); output struct shape is unreachable.`
                        })
                    } else {
                        recordStructCursorIfTargetFile({
                            uri: sc.uri,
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
                return outVs
            })
            return { outputs, callerEvalMutated, baseEvalMutated }
        }

        for (const sc of allScopesByKey.values()) {
            let res = currentIterSummaries.get(sc.scopeKey)
            if (res == null) {
                res = evaluateScope(sc, null, null, null, null, new Set([sc.scopeKey]), 0, false)
                currentIterSummaries.set(sc.scopeKey, res)
            }
            const outKindsSig = res.outputs.map(o => describeVersionSetSig(iterGraph, o)).join(',')
            const sig = `${outKindsSig}|${res.callerEvalMutated ? '1' : '0'}|${res.baseEvalMutated ? '1' : '0'}|${scopeCallerEvalTainted.has(sc.scopeKey) ? '1' : '0'}|${scopeBaseEvalTainted.has(sc.scopeKey) ? '1' : '0'}`
            const prev = summaries.get(sc.scopeKey)
            if (prev == null || prev.signature !== sig) {
                changed = true
                dirtyScopes.add(sc.scopeKey)
            }
            nextSummaries.set(sc.scopeKey, {
                scopeKey: sc.scopeKey,
                outputs: res.outputs,
                hasCallerEvalMutation: res.callerEvalMutated,
                hasBaseEvalMutation: res.baseEvalMutated,
                signature: sig
            })
        }

        // Synthesize merge-local consumption AFTER all scope call edges are populated so
        // evaluation order never affects top-level key discovery or per-call-site instantiation.
        if (isRecordable && iterPendingMerges.length > 0) {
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
                        iterAccesses.push({
                            role: 'reader',
                            baseVersions: pm.srcVs,
                            path: [key],
                            occurrence: occ,
                            rootVarName: pm.srcRootName,
                            onlyForFormalQueryScope: onlyForScope
                        })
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
                        iterAccesses.push({
                            role: 'existence_check',
                            baseVersions: pm.dstVs,
                            path: [key],
                            occurrence: checkOcc,
                            rootVarName: pm.dstVar,
                            onlyForFormalQueryScope: onlyForScope
                        })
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
                            iterAccesses.push({
                                role: 'reader',
                                baseVersions: pm.srcVs,
                                path: [key],
                                occurrence: readOcc,
                                rootVarName: pm.srcRootName,
                                onlyForFormalQueryScope: onlyForScope
                            })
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

        graph = iterGraph
        summaries = nextSummaries
        prevCallEdgeSigs = iterCallEdgeSigs
        if (isRecordable) {
            recordedAccesses = iterAccesses
            recordedCursors = iterCursors
            recordedStructCursors = iterStructCursors
            unlinkedAccesses = iterUnlinked
            unspecializedLocalHelperScopes = iterUnspecializedHelpers
        }
        return { changed, dirtyScopes }
    }

    // Run bounded joint fixed-point loop (converge summaries & call edges, then do final recording pass)
    let converged = false
    let lastDirty = new Set<string>()
    for (let iter = 0; iter < MAX_FIXED_POINT_ITERS; iter++) {
        const res = runFixedPointIteration(false)
        lastDirty = res.dirtyScopes
        if (!res.changed && iter > 0) {
            converged = true
            break
        }
    }
    if (!converged) {
        for (const dk of lastDirty) {
            nonConvergedScopes.add(dk)
        }
    }
    // Final recording pass over converged summaries
    runFixedPointIteration(true)

    return {
        ok: true,
        ...coverage,
        data: {
            sourcesByKey,
            canonicalTargetUri: targetIR.uri,
            targetKey,
            targetIR,
            allScopesByKey,
            graph,
            recordedAccesses,
            recordedCursors,
            recordedStructCursors,
            unlinkedAccesses,
            allWorkspaceSyntaxIssues,
            nonConvergedScopes,
            unspecializedLocalHelperScopes
        }
    }
}

export async function findFieldPathUsages (
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsagesWithStatusResult> {
    const {
        position,
        discoveryError,
        missingReleaseEnv,
        deps
    } = options

    const built = await buildWorkspaceFieldGraph(options)
    const { failedFiles, skippedFiles } = built
    if (!built.ok) {
        return makeUnsupportedResult(built.reason, failedFiles, skippedFiles)
    }

    const {
        canonicalTargetUri,
        targetIR,
        allScopesByKey,
        graph,
        recordedAccesses,
        recordedCursors,
        unlinkedAccesses,
        allWorkspaceSyntaxIssues,
        nonConvergedScopes
    } = built.data

    // Fail closed immediately if cursor is directly on a syntax issue in the target file
    for (const issue of targetIR.syntaxIssues) {
        if (isPositionWithinRange(position, issue.range)) {
            return makeUnsupportedResult(
                `Target expression failed syntax recovery (${issue.reason}).`,
                failedFiles,
                skippedFiles
            )
        }
    }

    // 4. Locate innermost cursor target at `(canonicalTargetUri, position)`
    const matchingCursors = recordedCursors.filter(c => isPositionWithinRange(position, c.range))
    if (matchingCursors.length === 0) {
        return makeUnsupportedResult(
            'No struct field access, struct(...) literal key, isfield/rmfield/setfield/getfield literal key, or literal-key helper argument found at cursor position.',
            failedFiles,
            skippedFiles
        )
    }
    matchingCursors.sort((a, b) => rangeSpanSize(a.range) - rangeSpanSize(b.range))
    const bestCursor = matchingCursors[0]
    const sameRangeCursors = matchingCursors.filter(c =>
        c.scopeKey === bestCursor.scopeKey &&
        c.range.start.line === bestCursor.range.start.line &&
        c.range.start.character === bestCursor.range.start.character &&
        c.range.end.line === bestCursor.range.end.line &&
        c.range.end.character === bestCursor.range.end.character
    )
    if (
        bestCursor.cursorKind === 'helper_key' &&
        sameRangeCursors.some(c =>
            c.cursorKind === 'helper_key' &&
            (c.rootVarName !== bestCursor.rootVarName || !pathsEqual(c.path, bestCursor.path))
        )
    ) {
        return makeUnsupportedResult(
            'Literal key in unrolled loop or helper targets multiple distinct struct targets and cannot be uniquely bound.',
            failedFiles,
            skippedFiles
        )
    }
    const mergedCursorVersions = new Set<VersionId>()
    for (const c of sameRangeCursors) {
        if (c.cursorKind === bestCursor.cursorKind && c.rootVarName === bestCursor.rootVarName && pathsEqual(c.path, bestCursor.path)) {
            for (const v of c.versions) {
                mergedCursorVersions.add(v)
            }
        }
    }
    const selected: RecordedCursorSite = { ...bestCursor, versions: mergedCursorVersions }

    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedResult(
            selected.unsupportedReason ?? 'Selected target is not supported for static struct field-path analysis.',
            failedFiles,
            skippedFiles
        )
    }

    // 5. Reject non-struct class receivers via shared StaticReceiverTypeResolver!
    const nonStructClass = await checkNonStructClassReceiver(
        selected.rootVarName,
        selected.scopeKey,
        canonicalTargetUri,
        targetIR,
        deps
    )
    if (nonStructClass != null) {
        return makeUnsupportedResult(
            `Target is an object property or method of class "${nonStructClass}", not a struct field; use find_declaration or find_referencing_symbols instead.`,
            failedFiles,
            skippedFiles
        )
    }

    // 6. Execute Directed Value-Version Cone Queries!
    const selectedVersions = selected.versions
    const selectedPath = selected.path

    const producerItems: FieldPathOccurrence[] = []
    const readerItems: FieldPathOccurrence[] = []
    const existenceItems: FieldPathOccurrence[] = []
    const unresolvedCandidates: FieldPathUnresolvedCandidate[] = []
    const producerReasons = new Set<string>()
    const readerReasons = new Set<string>()
    const existenceReasons = new Set<string>()
    const originLabels = new Set<string>()

    const addUnresolved = (cand: FieldPathUnresolvedCandidate): void => {
        const dup = unresolvedCandidates.some(u =>
            u.uri === cand.uri &&
            u.kind === cand.kind &&
            u.category === cand.category &&
            u.range.start.line === cand.range.start.line &&
            u.range.start.character === cand.range.start.character &&
            u.reason === cand.reason
        )
        if (!dup) {
            unresolvedCandidates.push(cand)
        }
        if (cand.category === 'producer' || cand.category === 'all') {
            producerReasons.add(cand.reason)
        }
        if (cand.category === 'reader' || cand.category === 'all') {
            readerReasons.add(cand.reason)
        }
        if (cand.category === 'existence_check' || cand.category === 'all') {
            existenceReasons.add(cand.reason)
        }
    }

    const addOccurrence = (list: FieldPathOccurrence[], occ: FieldPathOccurrence): void => {
        const dup = list.some(o =>
            o.uri === occ.uri &&
            o.syntaxKind === occ.syntaxKind &&
            o.matchRole === occ.matchRole &&
            o.range.start.line === occ.range.start.line &&
            o.range.start.character === occ.range.start.character
        )
        if (!dup) {
            list.push(occ)
        }
    }

    // (a) Backward Def-Use Cone for Producers (exclusively determines backward producer status!)
    const backwardVisited = new Set<string>()
    const backwardVisitedNodes = new Set<VersionId>()
    const backwardOriginNodes = new Set<VersionId>()
    const backProdActive = new Map<VersionId, number>()
    let backwardHasUncertainFieldPresence = false

    const walkBackwardProducers = (nodeId: VersionId, path: readonly string[]): void => {
        if (path.length > MAX_TRAVERSAL_PREFIX_DEPTH || (backProdActive.get(nodeId) ?? 0) >= MAX_SAME_NODE_ACTIVE_STACK) {
            backwardHasUncertainFieldPresence = true
            addUnresolved({
                uri: canonicalTargetUri,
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
            if (t.onlyForScopeKey != null && t.onlyForScopeKey !== selected.scopeKey) {
                continue
            }
            if (!pathScopeOverlaps(t.pathScope, path)) {
                continue
            }
            if (t.role === 'producer' || t.role === 'all') {
                addUnresolved({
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
                    backwardOriginNodes.add(nodeId)
                    if (path.length === 0) {
                        for (const fw of node.fieldWrites.values()) {
                            addOccurrence(producerItems, { ...fw, matchRole: 'descendant_write' })
                        }
                        return
                    }
                    const head = path[0]
                    const fw = node.fieldWrites.get(head)
                    const childVs = node.fields.get(head)
                    if (fw != null) {
                        if (path.length === 1) {
                            addOccurrence(producerItems, { ...fw, matchRole: 'exact' })
                        } else if (childVs != null && childVs.size > 0) {
                            for (const c of childVs) {
                                walkBackwardProducers(c, path.slice(1))
                            }
                        } else {
                            addOccurrence(producerItems, { ...fw, matchRole: 'ancestor_write' })
                        }
                    }
                    break
                }
                case 'write': {
                    if (pathsEqual(node.path, path)) {
                        originLabels.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                        addOccurrence(producerItems, { ...node.occurrence, matchRole: 'exact' })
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
                            addOccurrence(producerItems, { ...node.occurrence, matchRole: 'ancestor_write' })
                        }
                        return
                    }
                    if (isPathPrefix(path, node.path)) {
                    // Querying an intermediate struct: descendant write contributes descendant_write AND continue into prev
                        addOccurrence(producerItems, { ...node.occurrence, matchRole: 'descendant_write' })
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
                        addUnresolved({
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
                        addUnresolved({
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
                    addUnresolved({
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
                    if (node.mode === 'fill_missing') {
                        const dP = graph.getTopLevelKeyPresence(node.dst, topKey)
                        if (dP === 'always') {
                            for (const d of node.dst) {
                                walkBackwardProducers(d, path)
                            }
                        } else if (dP === 'never') {
                            for (const s of node.src) {
                                walkBackwardProducers(s, path)
                            }
                        } else {
                            for (const d of node.dst) {
                                walkBackwardProducers(d, path)
                            }
                            for (const s of node.src) {
                                walkBackwardProducers(s, path)
                            }
                            if (dP === 'unknown') {
                                backwardHasUncertainFieldPresence = true
                                addUnresolved({
                                    uri: node.uri,
                                    range: node.range,
                                    expression: node.expression,
                                    category: 'producer',
                                    kind: 'fieldnames_introspection',
                                    reason: `Destination presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                                })
                            }
                        }
                    } else {
                        const sP = graph.getTopLevelKeyPresence(node.src, topKey)
                        if (sP === 'always') {
                            for (const s of node.src) {
                                walkBackwardProducers(s, path)
                            }
                        } else if (sP === 'never') {
                            for (const d of node.dst) {
                                walkBackwardProducers(d, path)
                            }
                        } else {
                            for (const s of node.src) {
                                walkBackwardProducers(s, path)
                            }
                            for (const d of node.dst) {
                                walkBackwardProducers(d, path)
                            }
                            if (sP === 'unknown') {
                                backwardHasUncertainFieldPresence = true
                                addUnresolved({
                                    uri: node.uri,
                                    range: node.range,
                                    expression: node.expression,
                                    category: 'producer',
                                    kind: 'fieldnames_introspection',
                                    reason: `Source presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                                })
                            }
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
                        backwardOriginNodes.add(nodeId)
                    }
                    break
                }
                case 'persistent': {
                    originLabels.add(node.label)
                    if (node.mode === 'mutated') {
                        backwardHasUncertainFieldPresence = true
                        addUnresolved({
                            uri: canonicalTargetUri,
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
                    backwardOriginNodes.add(nodeId)
                    if (node.originClass !== 'independent_external_api') {
                        backwardHasUncertainFieldPresence = true
                        addUnresolved({
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: node.originClass === 'aggregate_element'
                                ? 'non_scalar_indexing'
                                : (node.originClass === 'dependent_external_api' ? 'unresolved_call_edge' : 'unknown_origin_access'),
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
            if (prevActive === 0) {
                backProdActive.delete(nodeId)
            } else {
                backProdActive.set(nodeId, prevActive)
            }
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

    const collectSliceNodeTaints = (nodeId: VersionId, path: readonly string[]): void => {
        for (const t of graph.nodeTaints.get(nodeId) ?? []) {
            if (t.onlyForScopeKey != null && t.onlyForScopeKey !== selected.scopeKey) {
                continue
            }
            if (!pathScopeOverlaps(t.pathScope, path)) {
                continue
            }
            // Forward slice taints NEVER retroactively downgrade producers!
            if (t.role === 'reader' || t.role === 'existence_check') {
                addUnresolved({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: t.role,
                    kind: t.kind,
                    reason: t.reason
                })
            } else if (t.role === 'all') {
                addUnresolved({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: 'reader',
                    kind: t.kind,
                    reason: t.reason
                })
                addUnresolved({
                    uri: t.uri,
                    range: t.range,
                    expression: t.expression,
                    category: 'existence_check',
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
            const reason = 'Recursive or growing-prefix struct cycle encountered during version-preserving walk.'
            addUnresolved({
                uri: canonicalTargetUri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'reader',
                kind: 'recursive_cycle',
                reason
            })
            addUnresolved({
                uri: canonicalTargetUri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'existence_check',
                kind: 'recursive_cycle',
                reason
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
                        addUnresolved({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'reader',
                            kind: node.kind === 'dynamic_write' ? node.kindTag : 'dynamic_rmfield',
                            reason: node.reason
                        })
                        addUnresolved({
                            uri: node.uri,
                            range: node.range,
                            expression: node.keyExpr,
                            category: 'existence_check',
                            kind: node.kind === 'dynamic_write' ? node.kindTag : 'dynamic_rmfield',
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
                    if (node.mode === 'fill_missing') {
                        const dP = graph.getTopLevelKeyPresence(node.dst, topKey)
                        if (dP === 'always') {
                            for (const d of node.dst) {
                                walkBackwardVersionPreserving(d, path)
                            }
                        } else if (dP === 'never') {
                            for (const s of node.src) {
                                walkBackwardVersionPreserving(s, path)
                            }
                        } else if (dP === 'conditional') {
                            for (const d of node.dst) {
                                walkBackwardVersionPreserving(d, path)
                            }
                            for (const s of node.src) {
                                walkBackwardVersionPreserving(s, path)
                            }
                        } else {
                            addUnresolved({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'reader',
                                kind: 'fieldnames_introspection',
                                reason: `Destination presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                            })
                            addUnresolved({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'existence_check',
                                kind: 'fieldnames_introspection',
                                reason: `Destination presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                            })
                        }
                    } else {
                        const sP = graph.getTopLevelKeyPresence(node.src, topKey)
                        if (sP === 'always') {
                            for (const s of node.src) {
                                walkBackwardVersionPreserving(s, path)
                            }
                        } else if (sP === 'never') {
                            for (const d of node.dst) {
                                walkBackwardVersionPreserving(d, path)
                            }
                        } else if (sP === 'conditional') {
                            for (const s of node.src) {
                                walkBackwardVersionPreserving(s, path)
                            }
                            for (const d of node.dst) {
                                walkBackwardVersionPreserving(d, path)
                            }
                        } else {
                            addUnresolved({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'reader',
                                kind: 'fieldnames_introspection',
                                reason: `Source presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                            })
                            addUnresolved({
                                uri: node.uri,
                                range: node.range,
                                expression: node.expression,
                                category: 'existence_check',
                                kind: 'fieldnames_introspection',
                                reason: `Source presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                            })
                        }
                    }
                    break
                }
                default:
                    break
            }
        } finally {
            if (prevActive === 0) {
                backVpActive.delete(nodeId)
            } else {
                backVpActive.set(nodeId, prevActive)
            }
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
            const reason = 'Recursive or growing-prefix struct cycle encountered during forward version-preserving walk.'
            addUnresolved({
                uri: canonicalTargetUri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'reader',
                kind: 'recursive_cycle',
                reason
            })
            addUnresolved({
                uri: canonicalTargetUri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'existence_check',
                kind: 'recursive_cycle',
                reason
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

            const children = graph.forwardAdj.get(nodeId)
            if (children == null) {
                return
            }

            for (const childId of children) {
                const child = graph.nodes.get(childId)
                if (child == null) {
                    continue
                }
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
                        if (child.dst.has(nodeId)) {
                            if (child.mode === 'fill_missing') {
                                walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                            } else {
                                const sP = graph.getTopLevelKeyPresence(child.src, topKey)
                                if (sP === 'never' || sP === 'conditional') {
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                } else if (sP === 'unknown') {
                                    addUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'reader',
                                        kind: 'fieldnames_introspection',
                                        reason: `Source presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
                                    })
                                    addUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'existence_check',
                                        kind: 'fieldnames_introspection',
                                        reason: `Source presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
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
                                const dP = graph.getTopLevelKeyPresence(child.dst, topKey)
                                if (dP === 'never' || dP === 'conditional') {
                                    if (graph.getTopLevelKeyPresence(child.src, topKey) !== 'never') {
                                        walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                    }
                                } else if (dP === 'unknown') {
                                    addUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'reader',
                                        kind: 'fieldnames_introspection',
                                        reason: `Destination presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
                                    })
                                    addUnresolved({
                                        uri: child.uri,
                                        range: child.range,
                                        expression: child.expression,
                                        category: 'existence_check',
                                        kind: 'fieldnames_introspection',
                                        reason: `Destination presence of top-level key "${topKey}" in ${child.expression} is statically unknown.`
                                    })
                                    walkForwardVersionPreserving(childId, path, canCrossSymbolicOutput)
                                }
                            }
                        }
                        break
                    }
                    case 'dynamic_write':
                    case 'dynamic_kill': {
                        const kindTag: FieldPathUnresolvedKind = child.kind === 'dynamic_write' ? child.kindTag : 'dynamic_rmfield'
                        if (child.kind === 'dynamic_write' && child.sourceVersions.has(nodeId)) {
                            addUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'reader',
                                kind: kindTag,
                                reason: child.reason
                            })
                            addUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.keyExpr,
                                category: 'existence_check',
                                kind: kindTag,
                                reason: child.reason
                            })
                        }
                        if (child.prev.has(nodeId)) {
                            // Treat overlapping dynamic mutation as a non-traversable taint boundary; propagate over strictly disjoint mutations!
                            if (pathScopeOverlaps(child.pathScope, path)) {
                                addUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    category: 'reader',
                                    kind: kindTag,
                                    reason: child.reason
                                })
                                addUnresolved({
                                    uri: child.uri,
                                    range: child.range,
                                    expression: child.keyExpr,
                                    category: 'existence_check',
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
                        if (pathScopeOverlaps(child.pathScope, path)) {
                            addUnresolved({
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
                        if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
                            const kindTag: FieldPathUnresolvedKind = child.originClass === 'aggregate_element'
                                ? 'non_scalar_indexing'
                                : 'unresolved_call_edge'
                            addUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.originClass,
                                category: 'reader',
                                kind: kindTag,
                                reason: child.reason
                            })
                            addUnresolved({
                                uri: child.uri,
                                range: child.range,
                                expression: child.originClass,
                                category: 'existence_check',
                                kind: kindTag,
                                reason: child.reason
                            })
                        }
                        break
                    }
                }
            }
        } finally {
            if (prevActive === 0) {
                fwdVpActive.delete(nodeId)
            } else {
                fwdVpActive.set(nodeId, prevActive)
            }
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

    // Propagate upstream field-presence uncertainty from backward cone into readers & existenceChecks
    if (backwardHasUncertainFieldPresence) {
        for (const r of producerReasons) {
            readerReasons.add(r)
            existenceReasons.add(r)
        }
    }

    // Match all recorded reader & existence-check occurrences against the version-preserving slice
    for (const acc of recordedAccesses) {
        if (acc.onlyForFormalQueryScope != null && acc.onlyForFormalQueryScope !== selected.scopeKey) {
            continue
        }
        let matchedRole: FieldMatchRole | null = null
        for (const bv of acc.baseVersions) {
            const pKeys = slicePairs.get(bv)
            if (pKeys == null) {
                continue
            }
            for (const pk of pKeys) {
                const slicePath = pk.length === 0 ? [] : pk.split('.')
                if (pathsEqual(slicePath, acc.path)) {
                    matchedRole = 'exact'
                    break
                } else if (isPathPrefix(slicePath, acc.path)) {
                    matchedRole = 'descendant_access'
                } else if (acc.path.length > 0 && isPathPrefix(acc.path, slicePath)) {
                    if (matchedRole == null) {
                        matchedRole = 'ancestor_access'
                    }
                }
            }
            if (matchedRole === 'exact') {
                break
            }
        }
        if (matchedRole != null) {
            const occ: FieldPathOccurrence = { ...acc.occurrence, matchRole: matchedRole }
            if (acc.role === 'reader') {
                addOccurrence(readerItems, occ)
            } else {
                addOccurrence(existenceItems, occ)
            }
        }
    }

    // 7. Anti-Silent-Exclusion Scan for Unlinked Unknown-Origin Receivers (path-aware!)
    //    Exclude proven-disjoint StructLiteralVersions (verifying nested field values too!) and
    //    independent_external_api (e.g. `jsondecode(fileread(...))`), while scanning unbound_param,
    //    aggregate_element, dependent_external_api, and opaque_expr!
    const isProvenDisjointBase = (
        baseSet: VersionSet,
        accessPath: readonly string[],
        isDynamic: boolean,
        seen: Set<string> = new Set(),
        activeNodeCounts: Map<VersionId, number> = new Map()
    ): boolean => {
        if (baseSet.size === 0 || accessPath.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return false
        }
        const pathKey = isDynamic ? '*' : accessPath.join('.')
        for (const id of baseSet) {
            const visitKey = `${id}|${pathKey}`
            if (seen.has(visitKey)) {
                continue
            }
            const curStack = activeNodeCounts.get(id) ?? 0
            if (curStack >= MAX_SAME_NODE_ACTIVE_STACK) {
                return false
            }
            seen.add(visitKey)
            const node = graph.nodes.get(id)
            if (node == null) {
                return false
            }
            if (slicePairs.has(id) || backwardOriginNodes.has(id) || backwardVisitedNodes.has(id)) {
                continue // Already accounted for in primary slice / backward cone
            }
            activeNodeCounts.set(id, curStack + 1)
            let disjoint = false
            try {
                if (node.kind === 'struct_literal') {
                    if (isDynamic || accessPath.length === 0) {
                        disjoint = true
                        for (const fv of node.fields.values()) {
                            if (fv.size > 0 && !isProvenDisjointBase(fv, [], true, seen, activeNodeCounts)) {
                                disjoint = false
                                break
                            }
                        }
                    } else {
                        const firstSeg = accessPath[0]
                        const fieldVal = node.fields.get(firstSeg)
                        disjoint = fieldVal == null || fieldVal.size === 0 || isProvenDisjointBase(fieldVal, accessPath.slice(1), false, seen, activeNodeCounts)
                    }
                } else if (node.kind === 'unknown' && node.originClass === 'independent_external_api') {
                    disjoint = true
                } else if (node.kind === 'copy') {
                    disjoint = isProvenDisjointBase(node.from, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'project') {
                    disjoint = isProvenDisjointBase(node.base, [...node.prefix, ...accessPath], isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'dynamic_project') {
                    disjoint = isProvenDisjointBase(node.base, [], true, seen, activeNodeCounts)
                } else if (node.kind === 'write') {
                    if (isDynamic || accessPath.length === 0) {
                        const prevOk = node.prev.size === 0 || isProvenDisjointBase(node.prev, [], true, seen, activeNodeCounts)
                        const rhsOk = node.rhs.size === 0 || isProvenDisjointBase(node.rhs, [], true, seen, activeNodeCounts)
                        disjoint = prevOk && rhsOk
                    } else if (isPathPrefix(node.path, accessPath)) {
                        const suffix = accessPath.slice(node.path.length)
                        disjoint = node.rhs.size === 0 || isProvenDisjointBase(node.rhs, suffix, false, seen, activeNodeCounts)
                    } else if (isPathPrefix(accessPath, node.path)) {
                        const prevOk = node.prev.size === 0 || isProvenDisjointBase(node.prev, accessPath, false, seen, activeNodeCounts)
                        const rhsOk = node.rhs.size === 0 || isProvenDisjointBase(node.rhs, [], true, seen, activeNodeCounts)
                        disjoint = prevOk && rhsOk
                    } else {
                        disjoint = node.prev.size === 0 || isProvenDisjointBase(node.prev, accessPath, false, seen, activeNodeCounts)
                    }
                } else if (node.kind === 'kill' || node.kind === 'dynamic_write' || node.kind === 'dynamic_kill') {
                    if (node.prev.size > 0 && isProvenDisjointBase(node.prev, accessPath, isDynamic, seen, activeNodeCounts)) {
                        disjoint = !(node.kind === 'dynamic_write' && node.sourceVersions.size > 0 && !isProvenDisjointBase(node.sourceVersions, [], true, seen, activeNodeCounts))
                    }
                } else if (node.kind === 'call_return') {
                    disjoint = isProvenDisjointBase(node.body, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'branch_join') {
                    disjoint = node.branches.length > 0 && node.branches.every(br => isProvenDisjointBase(br, accessPath, isDynamic, seen, activeNodeCounts))
                } else if (node.kind === 'merge') {
                    const dstOk = node.dst.size === 0 || isProvenDisjointBase(node.dst, accessPath, isDynamic, seen, activeNodeCounts)
                    const srcOk = node.src.size === 0 || isProvenDisjointBase(node.src, accessPath, isDynamic, seen, activeNodeCounts)
                    disjoint = (node.dst.size > 0 || node.src.size > 0) && dstOk && srcOk
                } else if (node.kind === 'persistent' && node.mode === 'init_once') {
                    disjoint = isProvenDisjointBase(node.init, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'param') {
                    const incoming = graph.paramIncomingArgs.get(id)
                    disjoint = incoming != null && incoming.size > 0 && isProvenDisjointBase(incoming, accessPath, isDynamic, seen, activeNodeCounts)
                }
            } finally {
                if (curStack === 0) {
                    activeNodeCounts.delete(id)
                } else {
                    activeNodeCounts.set(id, curStack)
                }
            }
            if (!disjoint) {
                return false
            }
        }
        return true
    }

    const targetLeaf = selectedPath[selectedPath.length - 1]
    for (const ul of unlinkedAccesses) {
        if (isProvenDisjointBase(ul.baseVersions, ul.path, ul.isDynamic)) {
            continue
        }
        // Check if this unlinked unknown-origin access could overlap target path (exact leaf/suffix, ancestor, descendant, or dynamic)
        let overlaps = false
        if (ul.isDynamic) {
            overlaps = ul.path.length === 0 ||
                selectedPath.some((_, idx) => pathsOverlap(selectedPath.slice(idx), ul.path))
        } else if (ul.path.length > 0 && targetLeaf != null) {
            const ulLeaf = ul.path[ul.path.length - 1]
            overlaps =
                ulLeaf === targetLeaf ||
                selectedPath.includes(ulLeaf) ||
                ul.path.includes(targetLeaf)
        }
        if (overlaps) {
            addUnresolved({
                uri: ul.uri,
                range: ul.range,
                expression: ul.expression,
                category: ul.role,
                kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
                reason: ul.reason
            })
        }
    }

    // 8. Apply Workspace-Wide Completeness Downgrades to ALL Three Categories
    for (const syn of allWorkspaceSyntaxIssues) {
        addUnresolved(syn)
    }
    for (const scopeKey of nonConvergedScopes) {
        const sc = allScopesByKey.get(scopeKey)
        if (sc != null) {
            addUnresolved({
                uri: sc.uri,
                range: sc.range,
                expression: sc.qualifiedName,
                category: 'all',
                kind: 'fixed_point_not_converged',
                reason: `Fixed-point propagation did not converge within ${MAX_FIXED_POINT_ITERS} iterations for "${sc.qualifiedName}".`
            })
        }
    }
    if (failedFiles.length > 0) {
        const msg = `${failedFiles.length} workspace file(s) failed to index.`
        producerReasons.add(msg)
        readerReasons.add(msg)
        existenceReasons.add(msg)
    }
    if (skippedFiles.length > 0) {
        const msg = `${skippedFiles.length} workspace file(s) were skipped due to size limits.`
        producerReasons.add(msg)
        readerReasons.add(msg)
        existenceReasons.add(msg)
    }
    if (discoveryError != null && discoveryError.length > 0) {
        const msg = `Workspace discovery was partial: ${discoveryError}`
        producerReasons.add(msg)
        readerReasons.add(msg)
        existenceReasons.add(msg)
    }
    if (missingReleaseEnv) {
        const msg = 'MATLAB release information unavailable; release-aware import precedence could not be verified as complete.'
        producerReasons.add(msg)
        readerReasons.add(msg)
        existenceReasons.add(msg)
    }

    const sortOccurrences = (items: FieldPathOccurrence[]): FieldPathOccurrence[] => {
        return [...items].sort((a, b) => {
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

    const producersResult: FieldPathCategoryResult = {
        status: producerReasons.size === 0 ? 'complete' : 'partial',
        reasons: Array.from(producerReasons),
        items: sortOccurrences(producerItems)
    }
    const readersResult: FieldPathCategoryResult = {
        status: readerReasons.size === 0 ? 'complete' : 'partial',
        reasons: Array.from(readerReasons),
        items: sortOccurrences(readerItems)
    }
    const existenceResult: FieldPathCategoryResult = {
        status: existenceReasons.size === 0 ? 'complete' : 'partial',
        reasons: Array.from(existenceReasons),
        items: sortOccurrences(existenceItems)
    }

    const overallStatus: FieldPathCompletenessStatus =
        producersResult.status === 'complete' &&
        readersResult.status === 'complete' &&
        existenceResult.status === 'complete'
            ? 'complete'
            : 'partial'

    const normalizeReason = (r: string): string => {
        const single = r.replace(/\s+/g, ' ').trim()
        return single.length > 160 ? `${single.slice(0, 157)}...` : single
    }
    const allReasons = Array.from(new Set([...producerReasons, ...readerReasons, ...existenceReasons].map(normalizeReason)))
    const summaryReason = allReasons.length <= 3
        ? allReasons.join(' ')
        : `${allReasons.slice(0, 3).join(' ')} (+${allReasons.length - 3} more)`

    return {
        status: overallStatus,
        reason: overallStatus === 'partial' ? summaryReason : undefined,
        workspaceScope: 'closed_world_indexed_workspace',
        query: {
            uri: canonicalTargetUri,
            range: selected.range,
            rootVariable: selected.rootVarName,
            fieldPath: selectedPath,
            canonicalPath: pathToKey(selectedPath),
            enclosingScope: selected.enclosingScope,
            origins: Array.from(originLabels).sort()
        },
        sources: fieldSources(built.data, producersResult.items, readersResult.items, existenceResult.items, unresolvedCandidates),
        producers: producersResult,
        readers: readersResult,
        existenceChecks: existenceResult,
        unresolvedCandidates,
        failedFiles,
        skippedFiles
    }
}

export function makeUnsupportedResult (
    reason: string,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): FieldPathUsagesWithStatusResult {
    const emptyCat: FieldPathCategoryResult = {
        status: 'unsupported',
        reasons: [reason],
        items: []
    }
    return {
        status: 'unsupported',
        reason,
        workspaceScope: 'closed_world_indexed_workspace',
        producers: emptyCat,
        readers: emptyCat,
        existenceChecks: emptyCat,
        sources: [],
        unresolvedCandidates: [],
        failedFiles,
        skippedFiles
    }
}

export function makeUnsupportedStructShapeResult (
    reason: string,
    maxDepth = 4,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): StructShapeAnalysis {
    const clampedDepth = Number.isInteger(maxDepth) ? Math.min(8, Math.max(1, maxDepth)) : 4
    return {
        status: 'unsupported',
        reason,
        workspaceScope: 'closed_world_indexed_workspace',
        producedStatus: 'unsupported',
        consumedStatus: 'unsupported',
        maxDepth: clampedDepth,
        truncatedByDepth: false,
        truncatedByFieldLimit: false,
        fieldCount: 0,
        unresolvedCandidateCount: 0,
        fields: {},
        sources: [],
        unresolvedCandidates: [],
        failedFiles,
        skippedFiles
    }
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
            if (curStack === 0) {
                activeNodeCounts.delete(id)
            } else {
                activeNodeCounts.set(id, curStack)
            }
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
            if (
                t.kind === 'fieldnames_introspection' ||
                t.kind === 'dynamic_field_access' ||
                t.kind === 'dynamic_rmfield' ||
                t.kind === 'dynamic_setfield_getfield' ||
                t.kind === 'recursive_cycle'
            ) {
                return true
            }
        }
    }
    return false
}

interface ProducedFieldAcc {
    presence: 'always' | 'conditional'
    readonly sites: FieldPathOccurrence[]
    readonly children: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    readonly partialReasons: Set<string>
    readonly unresolved: FieldPathUnresolvedCandidate[]
}

interface ProducedTreeAcc {
    readonly fields: Map<string, ProducedFieldAcc>
    truncatedByDepth: boolean
    readonly reasons: Set<string>
    readonly unresolved: FieldPathUnresolvedCandidate[]
    readonly origins: Set<string>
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
    readonly readers: FieldPathOccurrence[]
    readonly existenceChecks: FieldPathOccurrence[]
    readonly children: Map<string, ConsumedFieldAcc>
    readonly partialReasons: Set<string>
}

function dedupPushOccurrence (list: FieldPathOccurrence[], occ: FieldPathOccurrence): void {
    const dup = list.some(o =>
        o.uri === occ.uri &&
        o.syntaxKind === occ.syntaxKind &&
        o.conditional === occ.conditional &&
        o.range.start.line === occ.range.start.line &&
        o.range.start.character === occ.range.start.character
    )
    if (!dup) {
        list.push(occ)
    }
}

function dedupPushCandidate (list: FieldPathUnresolvedCandidate[], cand: FieldPathUnresolvedCandidate): void {
    const dup = list.some(u =>
        u.uri === cand.uri &&
        u.kind === cand.kind &&
        u.category === cand.category &&
        u.range.start.line === cand.range.start.line &&
        u.range.start.character === cand.range.start.character &&
        u.reason === cand.reason
    )
    if (!dup) {
        list.push(cand)
    }
}

function shallowCopyProducedFieldAcc (src: ProducedFieldAcc, budget: MaterializationBudget): ProducedFieldAcc {
    chargeMaterialization(budget, 1)
    return {
        presence: src.presence,
        sites: [...src.sites],
        children: new Map(src.children),
        truncatedByDepth: src.truncatedByDepth,
        partialReasons: new Set(src.partialReasons),
        unresolved: [...src.unresolved]
    }
}

function shallowCloneProducedTreeAcc (src: ProducedTreeAcc): ProducedTreeAcc {
    return {
        fields: new Map(src.fields),
        truncatedByDepth: src.truncatedByDepth,
        reasons: new Set(src.reasons),
        unresolved: [...src.unresolved],
        origins: new Set(src.origins)
    }
}

function downgradeProducedFieldMap (
    fields: ReadonlyMap<string, ProducedFieldAcc>,
    reasonsToAdd: readonly string[],
    unresolvedToAdd: readonly FieldPathUnresolvedCandidate[],
    budget: MaterializationBudget
): Map<string, ProducedFieldAcc> {
    const out = new Map<string, ProducedFieldAcc>()
    for (const [k, f] of fields.entries()) {
        if (!chargeMaterialization(budget, 1)) {
            break
        }
        const partialReasons = new Set(f.partialReasons)
        for (const r of reasonsToAdd) {
            partialReasons.add(r)
        }
        const unresolved = [...f.unresolved]
        for (const u of unresolvedToAdd) {
            dedupPushCandidate(unresolved, u)
        }
        const children = f.children.size > 0
            ? downgradeProducedFieldMap(f.children, reasonsToAdd, unresolvedToAdd, budget)
            : new Map<string, ProducedFieldAcc>()
        out.set(k, {
            presence: 'conditional',
            sites: [...f.sites],
            children,
            truncatedByDepth: f.truncatedByDepth,
            partialReasons,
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
    outReasons: Set<string>,
    outUnresolved: FieldPathUnresolvedCandidate[],
    seen: Set<ReadonlyMap<string, ProducedFieldAcc>> = new Set()
): void {
    if (seen.has(fields)) {
        return
    }
    seen.add(fields)
    for (const f of fields.values()) {
        for (const r of f.partialReasons) {
            outReasons.add(r)
        }
        for (const u of f.unresolved) {
            dedupPushCandidate(outUnresolved, u)
        }
        if (f.children.size > 0) {
            collectSurvivingProducedDiagnostics(f.children, outReasons, outUnresolved, seen)
        }
    }
}

function makeEmptyProducedTree (): ProducedTreeAcc {
    return {
        fields: new Map(),
        truncatedByDepth: false,
        reasons: new Set(),
        unresolved: [],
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
        const presentCount = maps.reduce((acc, m) => acc + (m.has(k) ? 1 : 0), 0)
        const alwaysPresent =
            !hasAbsentBranch &&
            maps.length > 0 &&
            presentCount === maps.length &&
            maps.every(m => m.get(k)?.presence === 'always')
        const sites: FieldPathOccurrence[] = []
        const partialReasons = new Set<string>()
        const unresolved: FieldPathUnresolvedCandidate[] = []
        let truncatedByDepth = false
        const childMaps: Array<ReadonlyMap<string, ProducedFieldAcc>> = []
        let childHasAbsent = hasAbsentBranch

        for (const m of maps) {
            const f = m.get(k)
            if (f == null) {
                childHasAbsent = true
                continue
            }
            for (const s of f.sites) {
                dedupPushOccurrence(sites, s)
            }
            for (const r of f.partialReasons) {
                partialReasons.add(r)
            }
            for (const u of f.unresolved) {
                dedupPushCandidate(unresolved, u)
            }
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
            sites,
            children: joinedChildren,
            truncatedByDepth,
            partialReasons,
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
        return shallowCloneProducedTreeAcc(trees[0])
    }
    const reasons = new Set<string>()
    const unresolved: FieldPathUnresolvedCandidate[] = []
    const origins = new Set<string>()
    let truncatedByDepth = false
    for (const t of trees) {
        if (t.truncatedByDepth) {
            truncatedByDepth = true
        }
        for (const r of t.reasons) {
            reasons.add(r)
        }
        for (const u of t.unresolved) {
            dedupPushCandidate(unresolved, u)
        }
        for (const o of t.origins) {
            origins.add(o)
        }
    }
    const fields = joinProducedFieldMaps(trees.map(t => t.fields), hasAbsentBranch, budget)
    if (budget.exhausted) {
        reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
    }
    return { fields, truncatedByDepth, reasons, unresolved, origins }
}

function sortAndCapSites (
    items: readonly FieldPathOccurrence[],
    cap: number
): StructShapeSite[] {
    const sorted = [...items].sort((a, b) => {
        const condCmp = (a.conditional ? 1 : 0) - (b.conditional ? 1 : 0)
        if (condCmp !== 0) {
            return condCmp
        }
        const uriCmp = a.uri.localeCompare(b.uri)
        if (uriCmp !== 0) {
            return uriCmp
        }
        const lineCmp = a.range.start.line - b.range.start.line
        if (lineCmp !== 0) {
            return lineCmp
        }
        const charCmp = a.range.start.character - b.range.start.character
        if (charCmp !== 0) {
            return charCmp
        }
        return a.syntaxKind.localeCompare(b.syntaxKind)
    })
    return sorted.slice(0, cap).map(o => ({
        uri: o.uri,
        range: o.range,
        expression: o.expression,
        enclosingScope: o.enclosingScope,
        syntaxKind: o.syntaxKind,
        conditional: o.conditional,
        viaHelper: o.viaHelper
    }))
}

export async function describeStructShape (
    options: DescribeStructShapeOptions
): Promise<StructShapeAnalysis> {
    const {
        position,
        discoveryError,
        missingReleaseEnv,
        deps
    } = options
    const maxDepth = Number.isInteger(options.maxDepth)
        ? Math.min(8, Math.max(1, options.maxDepth))
        : 4

    const built = await buildWorkspaceFieldGraph(options)
    const { failedFiles, skippedFiles } = built
    if (!built.ok) {
        return makeUnsupportedStructShapeResult(built.reason, maxDepth, failedFiles, skippedFiles)
    }

    const {
        canonicalTargetUri,
        targetIR,
        allScopesByKey,
        graph,
        recordedAccesses,
        recordedStructCursors,
        unlinkedAccesses,
        allWorkspaceSyntaxIssues,
        nonConvergedScopes,
        unspecializedLocalHelperScopes
    } = built.data

    // Fail closed if cursor is directly on a syntax issue in the target file
    for (const issue of targetIR.syntaxIssues) {
        if (isPositionWithinRange(position, issue.range)) {
            return makeUnsupportedStructShapeResult(
                `Target expression failed syntax recovery (${issue.reason}).`,
                maxDepth,
                failedFiles,
                skippedFiles
            )
        }
    }

    // Reject cursors inside arguments blocks or persistent/global declaration statements
    for (const sc of targetIR.scopes) {
        for (const declRange of sc.nonStructDeclRanges) {
            if (isPositionWithinRange(position, declRange)) {
                return makeUnsupportedStructShapeResult(
                    'Cursor is inside an arguments block or persistent/global declaration rather than an executable struct variable or parameter.',
                    maxDepth,
                    failedFiles,
                    skippedFiles
                )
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
    const matchingCursors = recordedStructCursors.filter(c => isPositionWithinRange(position, c.range))
    if (matchingCursors.length === 0) {
        return makeUnsupportedStructShapeResult(
            'No struct variable, function parameter, output parameter, or dotted struct prefix found at cursor position.',
            maxDepth,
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
    for (const c of matchingCursors) {
        if (
            c.cursorKind === bestCursor.cursorKind &&
            c.scopeKey === bestCursor.scopeKey &&
            c.rootVarName === bestCursor.rootVarName &&
            pathsEqual(c.prefixPath, bestCursor.prefixPath) &&
            c.range.start.line === bestCursor.range.start.line &&
            c.range.start.character === bestCursor.range.start.character &&
            c.range.end.line === bestCursor.range.end.line &&
            c.range.end.character === bestCursor.range.end.character
        ) {
            for (const v of c.versions) {
                mergedStructVersions.add(v)
            }
        }
    }
    const selected: RecordedStructCursorSite = { ...bestCursor, versions: mergedStructVersions }

    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedStructShapeResult(
            selected.unsupportedReason ?? 'Selected target is not supported for struct shape analysis.',
            maxDepth,
            failedFiles,
            skippedFiles
        )
    }

    // Reject statically typed non-struct class receivers
    const nonStructClass = await checkNonStructClassReceiver(
        selected.rootVarName,
        selected.scopeKey,
        canonicalTargetUri,
        targetIR,
        deps
    )
    if (nonStructClass != null) {
        return makeUnsupportedStructShapeResult(
            `Target is an object of class "${nonStructClass}", not a struct; use get_symbols_overview or find_declaration instead.`,
            maxDepth,
            failedFiles,
            skippedFiles
        )
    }

    const projVs = selected.prefixPath.length > 0
        ? graph.projectVersions(selected.versions, selected.prefixPath, canonicalTargetUri, selected.range)
        : selected.versions

    // ========================================================================
    // Step 1: Monotone Worklist Forward Consumed Tree (Correlated Two-Mask Lattice)
    // ========================================================================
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
    const consumedReasons = new Set<string>()
    const consumedUnresolved: FieldPathUnresolvedCandidate[] = []
    const consumedTree = new Map<string, ConsumedFieldAcc>()
    const consumedSubtreeTaints = new Map<string, Set<string>>()
    let consumedTruncatedByDepth = false
    let consumedHasEscapeTaint = false
    let sawStructTaintInForward = false
    let consumedVisitCount = 0

    const addConsumedUnresolved = (cand: FieldPathUnresolvedCandidate, relScopePath?: readonly string[]): void => {
        dedupPushCandidate(consumedUnresolved, cand)
        consumedReasons.add(cand.reason)
        if (relScopePath != null && relScopePath.length > 0) {
            const pk = pathToKey(relScopePath.slice(0, maxDepth))
            let s = consumedSubtreeTaints.get(pk)
            if (s == null) {
                s = new Set()
                consumedSubtreeTaints.set(pk, s)
            }
            s.add(cand.reason)
        }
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
                uri: canonicalTargetUri,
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
            consumedReasons.add(`Forward struct consumption traversal exceeded visit budget (${MAX_SHAPE_VISITS}).`)
            break
        }

        const st = convergedStates.get(stateKey)
        if (st == null) {
            continue
        }
        consumedVisitedNodes.add(st.nodeId)

        // Check taints attached to st.nodeId
        for (const t of graph.nodeTaints.get(st.nodeId) ?? []) {
            if (t.onlyForScopeKey != null && t.onlyForScopeKey !== selected.scopeKey) {
                continue
            }
            if (!pathScopeOverlaps(t.pathScope, st.currentPath)) {
                continue
            }
            if (t.role !== 'reader' && t.role !== 'existence_check' && t.role !== 'all') {
                continue
            }
            if (
                t.kind === 'fieldnames_introspection' ||
                t.kind === 'dynamic_field_access' ||
                t.kind === 'dynamic_rmfield' ||
                t.kind === 'dynamic_setfield_getfield'
            ) {
                sawStructTaintInForward = true
            }
            if (
                t.kind === 'eval_or_assignin_taint' ||
                t.kind === 'unresolved_call_edge' ||
                t.kind === 'nested_shared_mutation' ||
                t.kind === 'mutated_persistent_storage' ||
                t.kind === 'non_scalar_indexing'
            ) {
                consumedHasEscapeTaint = true
            }
            let relScope: readonly string[] | undefined = st.consumerRelPrefix.length > 0 ? st.consumerRelPrefix : undefined
            if (t.pathScope.kind !== 'all' && isPathPrefix(st.currentPath, t.pathScope.path)) {
                const sub = t.pathScope.path.slice(st.currentPath.length)
                if (maskCoversPath(st.anyMask, sub)) {
                    continue
                }
                relScope = [...st.consumerRelPrefix, ...sub]
            }
            addConsumedUnresolved({
                uri: t.uri,
                range: t.range,
                expression: t.expression,
                category: t.role === 'all' ? 'reader' : t.role,
                kind: t.kind,
                reason: t.reason
            }, relScope)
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

        const children = graph.forwardAdj.get(st.nodeId)
        if (children == null) {
            continue
        }
        for (const childId of children) {
            const child = graph.nodes.get(childId)
            if (child == null) {
                continue
            }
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
                        consumedHasEscapeTaint = true
                        addConsumedUnresolved({
                            uri: canonicalTargetUri,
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
                    const kindTag: FieldPathUnresolvedKind = child.kind === 'dynamic_write' ? child.kindTag : 'dynamic_rmfield'
                    if (child.kind === 'dynamic_write' && child.sourceVersions.has(st.nodeId)) {
                        consumedHasEscapeTaint = true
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
                        if (!pathScopeOverlaps(child.pathScope, st.currentPath)) {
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
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.keyExpr,
                            category: 'reader',
                            kind: 'dynamic_field_access',
                            reason: child.reason
                        }, st.consumerRelPrefix)
                    }
                    break
                }
                case 'unknown': {
                    if (child.originClass === 'aggregate_element' || child.originClass === 'dependent_external_api') {
                        consumedHasEscapeTaint = true
                        const kindTag: FieldPathUnresolvedKind = child.originClass === 'aggregate_element'
                            ? 'non_scalar_indexing'
                            : 'unresolved_call_edge'
                        addConsumedUnresolved({
                            uri: child.uri,
                            range: child.range,
                            expression: child.originClass,
                            category: 'reader',
                            kind: kindTag,
                            reason: child.reason
                        }, st.consumerRelPrefix)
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
                    readers: [],
                    existenceChecks: [],
                    children: new Map(),
                    partialReasons: new Set()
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
        for (const bv of acc.baseVersions) {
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
                for (let j = 1; j < rel.length; j++) {
                    consumedParentPaths.add(pathToKey(rel.slice(0, j)))
                }
                const isRequiredHere =
                    st.uncondMask != null &&
                    !maskCoversPath(st.uncondMask, accSuffix) &&
                    ((!acc.occurrence.conditional && acc.role === 'reader') || acc.enforcesPresence === true)

                if (rel.length > maxDepth) {
                    const capNode = ensureConsumedNode(rel.slice(0, maxDepth))
                    capNode.truncatedByDepth = true
                    consumedTruncatedByDepth = true
                    if (isRequiredHere) {
                        capNode.consumed = 'required'
                    } else if (acc.role === 'reader' && capNode.consumed === 'never') {
                        capNode.consumed = 'optional'
                    }
                    if (acc.role === 'existence_check') {
                        capNode.hasExistenceCheck = true
                    }
                } else {
                    const targetNode = ensureConsumedNode(rel)
                    if (isRequiredHere) {
                        targetNode.consumed = 'required'
                    } else if (acc.role === 'reader' && targetNode.consumed === 'never') {
                        targetNode.consumed = 'optional'
                    }
                    if (acc.role === 'existence_check') {
                        targetNode.hasExistenceCheck = true
                        dedupPushOccurrence(targetNode.existenceChecks, acc.occurrence)
                    } else {
                        dedupPushOccurrence(targetNode.readers, acc.occurrence)
                    }
                }
            }
        }
    }

    // Attach subtree-scoped consumed taints to matching nodes
    for (const [pk, rSet] of consumedSubtreeTaints.entries()) {
        const segs = pk.split('.').filter(s => s.length > 0)
        if (segs.length > 0) {
            const target = ensureConsumedNode(segs.slice(0, maxDepth))
            for (const r of rSet) {
                target.partialReasons.add(r)
            }
        }
    }

    // ========================================================================
    // Step 2: Non-Struct / Scalar-Leaf Guard (on Projected Version!)
    // ========================================================================
    const hasStructProv = hasTransitiveStructProvenanceAt(graph, projVs, [])
    const hasProjStructTaint = hasStructSpecificNodeTaint(graph, projVs, selected.scopeKey)
    if (!hasStructProv && !hasProjStructTaint && consumedTree.size === 0 && !sawStructTaintInForward) {
        return makeUnsupportedStructShapeResult(
            'Target expression does not resolve to a struct value (it appears to be a scalar, array, or non-struct leaf).',
            maxDepth,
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

    const overlayWriteOnProducedTree = (
        base: ProducedTreeAcc,
        rel: readonly string[],
        occurrence: FieldPathOccurrence,
        rhsVs: VersionSet,
        baseDepth: number,
        parentRelPrefix: readonly string[]
    ): { readonly tree: ProducedTreeAcc, readonly hitCycle: boolean } => {
        const out = shallowCloneProducedTreeAcc(base)
        if (rel.length === 0) {
            return { tree: out, hitCycle: false }
        }
        const remainingBudget = maxDepth - baseDepth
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
                    out.reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
                    return { tree: out, hitCycle: true }
                }
                f = {
                    presence: 'always',
                    sites: [],
                    children: new Map(),
                    truncatedByDepth: false,
                    partialReasons: new Set(),
                    unresolved: []
                }
                curMap.set(seg, f)
            } else {
                f = shallowCopyProducedFieldAcc(existing, materializationBudget)
                f.presence = 'always'
                curMap.set(seg, f)
                if (materializationBudget.exhausted) {
                    out.reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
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
        curField.sites.push(occurrence)
        curField.children.clear()
        curField.truncatedByDepth = false
        curField.partialReasons.clear()
        curField.unresolved.length = 0
        let hitCycle = false
        const fullRel = [...parentRelPrefix, ...rel]
        if (shouldTreatValueAsStruct(rhsVs, fullRel)) {
            const rhsRes = computeProducedSet(rhsVs, [], baseDepth + rel.length, fullRel)
            hitCycle = rhsRes.hitCycle
            for (const [ck, cf] of rhsRes.tree.fields.entries()) {
                curField.children.set(ck, cf)
            }
            if (rhsRes.tree.truncatedByDepth) {
                curField.truncatedByDepth = true
            }
            for (const r of rhsRes.tree.reasons) {
                curField.partialReasons.add(r)
            }
            for (const u of rhsRes.tree.unresolved) {
                dedupPushCandidate(curField.unresolved, u)
            }
            for (const o of rhsRes.tree.origins) {
                out.origins.add(o)
            }
        }
        out.truncatedByDepth = anyFieldTruncatedByDepth(out.fields)
        return { tree: out, hitCycle }
    }

    const deletePathFromProducedTree = (base: ProducedTreeAcc, rel: readonly string[]): ProducedTreeAcc => {
        const out = shallowCloneProducedTreeAcc(base)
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

    const computeProducedNode = (
        nodeId: VersionId,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[]
    ): { readonly tree: ProducedTreeAcc, readonly hitCycle: boolean } => {
        if (materializationBudget.exhausted) {
            const cap = makeEmptyProducedTree()
            cap.reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
            return { tree: cap, hitCycle: true }
        }
        const curStackCount = producedActiveNodeCounts.get(nodeId) ?? 0
        if (prefixPath.length > MAX_TRAVERSAL_PREFIX_DEPTH || curStackCount >= MAX_SAME_NODE_ACTIVE_STACK) {
            const cyc = makeEmptyProducedTree()
            const reason = 'Recursive or growing-prefix struct value cycle encountered while reconstructing produced shape.'
            cyc.reasons.add(reason)
            dedupPushCandidate(cyc.unresolved, {
                uri: canonicalTargetUri,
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
            cyc.reasons.add(reason)
            dedupPushCandidate(cyc.unresolved, {
                uri: canonicalTargetUri,
                range: selected.range,
                expression: selected.rootVarName,
                category: 'producer',
                kind: 'recursive_cycle',
                reason
            })
            return { tree: cyc, hitCycle: true }
        }
        producedVisitCount += 1
        if (producedVisitCount > MAX_SHAPE_VISITS) {
            const cap = makeEmptyProducedTree()
            cap.reasons.add(`Backward produced shape traversal exceeded visit budget (${MAX_SHAPE_VISITS}).`)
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
            if (depth >= maxDepth) {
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
                                const sub = computeProducedSet(childVs, prefixPath.slice(1), depth, relPrefix)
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
                                    resTree.reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
                                    hitCycle = true
                                    break
                                }
                                const fw = node.fieldWrites.get(k)
                                const fieldAcc: ProducedFieldAcc = {
                                    presence: 'always',
                                    sites: fw != null ? [fw] : [],
                                    children: new Map(),
                                    truncatedByDepth: false,
                                    partialReasons: new Set(),
                                    unresolved: []
                                }
                                const childRel = [...relPrefix, k]
                                if (shouldTreatValueAsStruct(valVs, childRel)) {
                                    const sub = computeProducedSet(valVs, [], depth + 1, childRel)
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
                                    for (const r of sub.tree.reasons) {
                                        fieldAcc.partialReasons.add(r)
                                    }
                                    for (const u of sub.tree.unresolved) {
                                        dedupPushCandidate(fieldAcc.unresolved, u)
                                    }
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
                            const sub = computeProducedSet(node.rhs, [], depth, relPrefix)
                            resTree = sub.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(node.path, prefixPath)) {
                            const sub = computeProducedSet(node.rhs, prefixPath.slice(node.path.length), depth, relPrefix)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            const rel = node.path.slice(prefixPath.length)
                            const overlaid = overlayWriteOnProducedTree(
                                prevSub.tree,
                                rel,
                                node.occurrence,
                                node.rhs,
                                depth,
                                relPrefix
                            )
                            resTree = overlaid.tree
                            resTree.origins.add(node.occurrence.originLabel ?? node.occurrence.enclosingScope)
                            hitCycle = prevSub.hitCycle || overlaid.hitCycle
                        } else {
                            const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'kill': {
                        if (isPathPrefix(node.path, prefixPath)) {
                            resTree = makeEmptyProducedTree()
                        } else if (isPathPrefix(prefixPath, node.path)) {
                            const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = deletePathFromProducedTree(prevSub.tree, node.path.slice(prefixPath.length))
                            hitCycle = prevSub.hitCycle
                        } else {
                            const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                            resTree = prevSub.tree
                            hitCycle = prevSub.hitCycle
                        }
                        break
                    }
                    case 'dynamic_write': {
                        const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
                        resTree = prevSub.tree
                        hitCycle = prevSub.hitCycle
                        if (pathScopeOverlaps(node.pathScope, prefixPath)) {
                            resTree.reasons.add(node.reason)
                            dedupPushCandidate(resTree.unresolved, {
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
                        const prevSub = computeProducedSet(node.prev, prefixPath, depth, relPrefix)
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
                            resTree.reasons.add(node.reason)
                            dedupPushCandidate(resTree.unresolved, killCand)
                            if (node.pathScope.kind === 'all' || isPathPrefix(node.pathScope.path, prefixPath)) {
                                const downgraded = downgradeProducedFieldMap(resTree.fields, [node.reason], [killCand], materializationBudget)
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
                                    copy.partialReasons.add(node.reason)
                                    dedupPushCandidate(copy.unresolved, killCand)
                                    const downgradedChildren = downgradeProducedFieldMap(copy.children, [node.reason], [killCand], materializationBudget)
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
                        resTree.reasons.add(node.reason)
                        dedupPushCandidate(resTree.unresolved, {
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
                        const sub = computeProducedSet(node.from, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'project': {
                        const sub = computeProducedSet(node.base, [...node.prefix, ...prefixPath], depth, relPrefix)
                        resTree = sub.tree
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'call_return': {
                        const sub = computeProducedSet(node.body, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        resTree.origins.add(node.label)
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'branch_join': {
                        const brTrees: ProducedTreeAcc[] = []
                        for (const br of node.branches) {
                            const sub = computeProducedSet(br, prefixPath, depth, relPrefix)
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
                            if (node.mode === 'fill_missing') {
                                const dP = graph.getTopLevelKeyPresence(node.dst, topKey)
                                if (dP === 'always') {
                                    const sub = computeProducedSet(node.dst, prefixPath, depth, relPrefix)
                                    resTree = sub.tree
                                    hitCycle = sub.hitCycle
                                } else if (dP === 'never') {
                                    const sub = computeProducedSet(node.src, prefixPath, depth, relPrefix)
                                    resTree = sub.tree
                                    hitCycle = sub.hitCycle
                                } else {
                                    const dSub = computeProducedSet(node.dst, prefixPath, depth, relPrefix)
                                    const sSub = computeProducedSet(node.src, prefixPath, depth, relPrefix)
                                    resTree = joinProducedTrees([dSub.tree, sSub.tree], false, materializationBudget)
                                    hitCycle = dSub.hitCycle || sSub.hitCycle
                                    if (dP === 'unknown') {
                                        const reason = `Destination presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                                        resTree.reasons.add(reason)
                                        dedupPushCandidate(resTree.unresolved, {
                                            uri: node.uri,
                                            range: node.range,
                                            expression: node.expression,
                                            category: 'producer',
                                            kind: 'fieldnames_introspection',
                                            reason
                                        })
                                    }
                                }
                            } else {
                                const sP = graph.getTopLevelKeyPresence(node.src, topKey)
                                if (sP === 'always') {
                                    const sub = computeProducedSet(node.src, prefixPath, depth, relPrefix)
                                    resTree = sub.tree
                                    hitCycle = sub.hitCycle
                                } else if (sP === 'never') {
                                    const sub = computeProducedSet(node.dst, prefixPath, depth, relPrefix)
                                    resTree = sub.tree
                                    hitCycle = sub.hitCycle
                                } else {
                                    const sSub = computeProducedSet(node.src, prefixPath, depth, relPrefix)
                                    const dSub = computeProducedSet(node.dst, prefixPath, depth, relPrefix)
                                    resTree = joinProducedTrees([sSub.tree, dSub.tree], false, materializationBudget)
                                    hitCycle = sSub.hitCycle || dSub.hitCycle
                                    if (sP === 'unknown') {
                                        const reason = `Source presence of top-level key "${topKey}" in ${node.expression} is statically unknown.`
                                        resTree.reasons.add(reason)
                                        dedupPushCandidate(resTree.unresolved, {
                                            uri: node.uri,
                                            range: node.range,
                                            expression: node.expression,
                                            category: 'producer',
                                            kind: 'fieldnames_introspection',
                                            reason
                                        })
                                    }
                                }
                            }
                            break
                        }

                        // Shallow 1-level merge at prefixPath === []
                        const dSub = computeProducedSet(node.dst, [], depth, relPrefix)
                        const sSub = computeProducedSet(node.src, [], depth, relPrefix)
                        hitCycle = dSub.hitCycle || sSub.hitCycle
                        const merged = makeEmptyProducedTree()
                        merged.truncatedByDepth = dSub.tree.truncatedByDepth || sSub.tree.truncatedByDepth
                        for (const r of [...dSub.tree.reasons, ...sSub.tree.reasons]) {
                            merged.reasons.add(r)
                        }
                        for (const u of [...dSub.tree.unresolved, ...sSub.tree.unresolved]) {
                            dedupPushCandidate(merged.unresolved, u)
                        }
                        for (const o of [...dSub.tree.origins, ...sSub.tree.origins]) {
                            merged.origins.add(o)
                        }
                        const primaryTree = node.mode === 'fill_missing' ? dSub.tree : sSub.tree
                        const primaryReasons = Array.from(primaryTree.reasons)
                        const primaryTainted = primaryReasons.length > 0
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
                                    for (const pr of primaryReasons) {
                                        preserved.partialReasons.add(pr)
                                    }
                                    for (const pu of primaryTree.unresolved) {
                                        dedupPushCandidate(preserved.unresolved, pu)
                                    }
                                    if (preserved.children.size > 0) {
                                        const downgradedChildren = downgradeProducedFieldMap(
                                            preserved.children,
                                            primaryReasons,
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
                                const sites: FieldPathOccurrence[] = []
                                for (const s of [...primary.sites, ...fallback.sites]) {
                                    dedupPushOccurrence(sites, s)
                                }
                                const partialReasons = new Set<string>([...primary.partialReasons, ...fallback.partialReasons])
                                const unresolved: FieldPathUnresolvedCandidate[] = []
                                for (const u of [...primary.unresolved, ...fallback.unresolved]) {
                                    dedupPushCandidate(unresolved, u)
                                }
                                if (primaryTainted) {
                                    for (const pr of primaryReasons) {
                                        partialReasons.add(pr)
                                    }
                                    for (const pu of primaryTree.unresolved) {
                                        dedupPushCandidate(unresolved, pu)
                                    }
                                }
                                const children = joinProducedFieldMaps([primary.children, fallback.children], primaryTainted, materializationBudget)
                                merged.fields.set(k, {
                                    presence: (primary.presence === 'always' || fallback.presence === 'always') ? 'always' : 'conditional',
                                    sites,
                                    children,
                                    truncatedByDepth: primary.truncatedByDepth || fallback.truncatedByDepth,
                                    partialReasons,
                                    unresolved
                                })
                            }
                        }
                        if (materializationBudget.exhausted) {
                            merged.reasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
                        }
                        resTree = merged
                        break
                    }
                    case 'param': {
                        const incoming = graph.paramIncomingArgs.get(node.id)
                        if (incoming != null && incoming.size > 0) {
                            const argTrees: ProducedTreeAcc[] = []
                            for (const argId of incoming) {
                                const sub = computeProducedNode(argId, prefixPath, depth, relPrefix)
                                if (sub.hitCycle) {
                                    hitCycle = true
                                }
                                argTrees.push(sub.tree)
                            }
                            resTree = joinProducedTrees(argTrees, false, materializationBudget)
                        } else {
                            resTree.origins.add(node.label)
                            const reason = `Input parameter "${node.label}" has no statically linked callers in the indexed workspace.`
                            resTree.reasons.add(reason)
                            dedupPushCandidate(resTree.unresolved, {
                                uri: canonicalTargetUri,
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
                            resTree.reasons.add(reason)
                            dedupPushCandidate(resTree.unresolved, {
                                uri: canonicalTargetUri,
                                range: selected.range,
                                expression: node.label,
                                category: 'producer',
                                kind: 'mutated_persistent_storage',
                                reason
                            })
                            break
                        }
                        const sub = computeProducedSet(node.init, prefixPath, depth, relPrefix)
                        resTree = sub.tree
                        resTree.origins.add(node.label)
                        hitCycle = sub.hitCycle
                        break
                    }
                    case 'unknown': {
                        if (node.originClass !== 'independent_external_api') {
                            backwardHasEscapeTaint = true
                        }
                        if (node.inputVersions.size > 0) {
                            const sub = computeProducedSet(node.inputVersions, prefixPath, depth, relPrefix)
                            resTree = sub.tree
                            hitCycle = sub.hitCycle
                        }
                        resTree.reasons.add(node.reason)
                        dedupPushCandidate(resTree.unresolved, {
                            uri: node.uri,
                            range: node.range,
                            expression: node.originClass,
                            category: 'producer',
                            kind: node.originClass === 'aggregate_element'
                                ? 'non_scalar_indexing'
                                : (node.originClass === 'dependent_external_api' ? 'unresolved_call_edge' : 'unknown_origin_access'),
                            reason: node.reason
                        })
                        break
                    }
                }
            }

            // Apply node-level producer taints overlapping prefixPath
            for (const t of graph.nodeTaints.get(nodeId) ?? []) {
                if (t.onlyForScopeKey != null && t.onlyForScopeKey !== selected.scopeKey) {
                    continue
                }
                if (!pathScopeOverlaps(t.pathScope, prefixPath)) {
                    continue
                }
                if (t.role !== 'producer' && t.role !== 'all') {
                    continue
                }
                if (
                    t.kind === 'eval_or_assignin_taint' ||
                    t.kind === 'unresolved_call_edge' ||
                    t.kind === 'nested_shared_mutation' ||
                    t.kind === 'mutated_persistent_storage' ||
                    t.kind === 'non_scalar_indexing'
                ) {
                    backwardHasEscapeTaint = true
                }
                resTree.reasons.add(t.reason)
                dedupPushCandidate(resTree.unresolved, {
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
            if (curStackCount === 0) {
                producedActiveNodeCounts.delete(nodeId)
            } else {
                producedActiveNodeCounts.set(nodeId, curStackCount)
            }
        }

        if (!hitCycle && !materializationBudget.exhausted) {
            producedMemo.set(memoKey, shallowCloneProducedTreeAcc(resTree))
        }
        return { tree: resTree, hitCycle }
    }

    const computeProducedSet = (
        vs: VersionSet,
        prefixPath: readonly string[],
        depth: number,
        relPrefix: readonly string[]
    ): { readonly tree: ProducedTreeAcc, readonly hitCycle: boolean } => {
        if (vs.size === 0) {
            return { tree: makeEmptyProducedTree(), hitCycle: false }
        }
        const trees: ProducedTreeAcc[] = []
        let anyCycle = false
        for (const id of vs) {
            const sub = computeProducedNode(id, prefixPath, depth, relPrefix)
            if (sub.hitCycle) {
                anyCycle = true
            }
            trees.push(sub.tree)
        }
        return { tree: joinProducedTrees(trees, false, materializationBudget), hitCycle: anyCycle }
    }

    const producedRootRes = computeProducedSet(selected.versions, selected.prefixPath, 0, [])
    const producedTree = producedRootRes.tree

    // ========================================================================
    // Step 4: Scoped Anti-Silent-Exclusion + Workspace Completeness Downgrades
    // ========================================================================
    const producedReasons = new Set<string>(producedTree.reasons)
    const directUnresolved: FieldPathUnresolvedCandidate[] = []
    const workspaceUnlinkedUnresolved: FieldPathUnresolvedCandidate[] = []
    for (const u of producedTree.unresolved) {
        dedupPushCandidate(directUnresolved, u)
    }
    collectSurvivingProducedDiagnostics(producedTree.fields, producedReasons, directUnresolved)
    if (materializationBudget.exhausted) {
        producedReasons.add(`Backward produced shape materialization exceeded node budget (${MAX_MATERIALIZED_FIELD_NODES}).`)
    }
    for (const u of consumedUnresolved) {
        dedupPushCandidate(directUnresolved, u)
    }

    if (unspecializedLocalHelperScopes.has(selected.scopeKey)) {
        consumedReasons.add(
            `Struct cursor is inside key-parametric local helper "${selected.enclosingScope}"; dynamic accesses are evaluated at caller specialization sites rather than on the symbolic helper body.`
        )
    }

    const addShapeUnresolved = (cand: FieldPathUnresolvedCandidate, isDirect = true): void => {
        dedupPushCandidate(isDirect ? directUnresolved : workspaceUnlinkedUnresolved, cand)
        if (cand.category === 'producer' || cand.category === 'all') {
            producedReasons.add(cand.reason)
        }
        if (cand.category === 'reader' || cand.category === 'existence_check' || cand.category === 'all') {
            consumedReasons.add(cand.reason)
        }
    }

    const isProvenDisjointForShape = (
        baseSet: VersionSet,
        accessPath: readonly string[],
        isDynamic: boolean,
        seen: Set<string> = new Set(),
        activeNodeCounts: Map<VersionId, number> = new Map()
    ): boolean => {
        if (baseSet.size === 0 || accessPath.length > MAX_TRAVERSAL_PREFIX_DEPTH) {
            return false
        }
        const pathKey = isDynamic ? '*' : accessPath.join('.')
        for (const id of baseSet) {
            const visitKey = `${id}|${pathKey}`
            if (seen.has(visitKey)) {
                continue
            }
            const curStack = activeNodeCounts.get(id) ?? 0
            if (curStack >= MAX_SAME_NODE_ACTIVE_STACK) {
                return false
            }
            seen.add(visitKey)
            const node = graph.nodes.get(id)
            if (node == null) {
                return false
            }
            if (consumedVisitedNodes.has(id) || backwardVisitedNodes.has(id)) {
                continue
            }
            activeNodeCounts.set(id, curStack + 1)
            let disjoint = false
            try {
                if (node.kind === 'struct_literal') {
                    if (isDynamic || accessPath.length === 0) {
                        disjoint = true
                        for (const fv of node.fields.values()) {
                            if (fv.size > 0 && !isProvenDisjointForShape(fv, [], true, seen, activeNodeCounts)) {
                                disjoint = false
                                break
                            }
                        }
                    } else {
                        const fieldVal = node.fields.get(accessPath[0])
                        disjoint = fieldVal == null || fieldVal.size === 0 || isProvenDisjointForShape(fieldVal, accessPath.slice(1), false, seen, activeNodeCounts)
                    }
                } else if (node.kind === 'unknown' && node.originClass === 'independent_external_api') {
                    disjoint = true
                } else if (node.kind === 'copy') {
                    disjoint = isProvenDisjointForShape(node.from, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'project') {
                    disjoint = isProvenDisjointForShape(node.base, [...node.prefix, ...accessPath], isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'dynamic_project') {
                    disjoint = isProvenDisjointForShape(node.base, [], true, seen, activeNodeCounts)
                } else if (node.kind === 'write') {
                    if (isDynamic || accessPath.length === 0) {
                        const prevOk = node.prev.size === 0 || isProvenDisjointForShape(node.prev, [], true, seen, activeNodeCounts)
                        const rhsOk = node.rhs.size === 0 || isProvenDisjointForShape(node.rhs, [], true, seen, activeNodeCounts)
                        disjoint = prevOk && rhsOk
                    } else if (isPathPrefix(node.path, accessPath)) {
                        const suffix = accessPath.slice(node.path.length)
                        disjoint = node.rhs.size === 0 || isProvenDisjointForShape(node.rhs, suffix, false, seen, activeNodeCounts)
                    } else if (isPathPrefix(accessPath, node.path)) {
                        const prevOk = node.prev.size === 0 || isProvenDisjointForShape(node.prev, accessPath, false, seen, activeNodeCounts)
                        const rhsOk = node.rhs.size === 0 || isProvenDisjointForShape(node.rhs, [], true, seen, activeNodeCounts)
                        disjoint = prevOk && rhsOk
                    } else {
                        disjoint = node.prev.size === 0 || isProvenDisjointForShape(node.prev, accessPath, false, seen, activeNodeCounts)
                    }
                } else if (node.kind === 'kill' || node.kind === 'dynamic_write' || node.kind === 'dynamic_kill') {
                    if (node.prev.size > 0 && isProvenDisjointForShape(node.prev, accessPath, isDynamic, seen, activeNodeCounts)) {
                        disjoint = !(node.kind === 'dynamic_write' && node.sourceVersions.size > 0 && !isProvenDisjointForShape(node.sourceVersions, [], true, seen, activeNodeCounts))
                    }
                } else if (node.kind === 'call_return') {
                    disjoint = isProvenDisjointForShape(node.body, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'branch_join') {
                    disjoint = node.branches.length > 0 && node.branches.every(br => isProvenDisjointForShape(br, accessPath, isDynamic, seen, activeNodeCounts))
                } else if (node.kind === 'merge') {
                    const dstOk = node.dst.size === 0 || isProvenDisjointForShape(node.dst, accessPath, isDynamic, seen, activeNodeCounts)
                    const srcOk = node.src.size === 0 || isProvenDisjointForShape(node.src, accessPath, isDynamic, seen, activeNodeCounts)
                    disjoint = (node.dst.size > 0 || node.src.size > 0) && dstOk && srcOk
                } else if (node.kind === 'persistent' && node.mode === 'init_once') {
                    disjoint = isProvenDisjointForShape(node.init, accessPath, isDynamic, seen, activeNodeCounts)
                } else if (node.kind === 'param') {
                    const incoming = graph.paramIncomingArgs.get(id)
                    disjoint = incoming != null && incoming.size > 0 && isProvenDisjointForShape(incoming, accessPath, isDynamic, seen, activeNodeCounts)
                }
            } finally {
                if (curStack === 0) {
                    activeNodeCounts.delete(id)
                } else {
                    activeNodeCounts.set(id, curStack)
                }
            }
            if (!disjoint) {
                return false
            }
        }
        return true
    }

    for (const ul of unlinkedAccesses) {
        let directlyReachable = false
        for (const bv of ul.baseVersions) {
            if (backwardVisitedNodes.has(bv) || consumedVisitedNodes.has(bv)) {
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
        if (!escapeRelevant) {
            continue
        }
        if (isProvenDisjointForShape(ul.baseVersions, ul.path, ul.isDynamic)) {
            continue
        }
        addShapeUnresolved({
            uri: ul.uri,
            range: ul.range,
            expression: ul.expression,
            category: ul.role,
            kind: ul.kind ?? (ul.isDynamic ? 'dynamic_field_access' : 'unknown_origin_access'),
            reason: ul.reason
        }, false)
    }

    // Apply workspace-wide completeness downgrades
    for (const syn of allWorkspaceSyntaxIssues) {
        addShapeUnresolved(syn)
    }
    for (const scopeKey of nonConvergedScopes) {
        const sc = allScopesByKey.get(scopeKey)
        if (sc != null) {
            addShapeUnresolved({
                uri: sc.uri,
                range: sc.range,
                expression: sc.qualifiedName,
                category: 'all',
                kind: 'fixed_point_not_converged',
                reason: `Fixed-point propagation did not converge within ${MAX_FIXED_POINT_ITERS} iterations for "${sc.qualifiedName}".`
            })
        }
    }
    if (failedFiles.length > 0) {
        const msg = `${failedFiles.length} workspace file(s) failed to index.`
        producedReasons.add(msg)
        consumedReasons.add(msg)
    }
    if (skippedFiles.length > 0) {
        const msg = `${skippedFiles.length} workspace file(s) were skipped due to size limits.`
        producedReasons.add(msg)
        consumedReasons.add(msg)
    }
    if (discoveryError != null && discoveryError.length > 0) {
        const msg = `Workspace discovery was partial: ${discoveryError}`
        producedReasons.add(msg)
        consumedReasons.add(msg)
    }
    if (missingReleaseEnv) {
        const msg = 'MATLAB release information unavailable; release-aware import precedence could not be verified as complete.'
        producedReasons.add(msg)
        consumedReasons.add(msg)
    }

    // ========================================================================
    // Step 5: Assemble Unified Nested StructShapeFieldNode Tree (Capped)
    // ========================================================================
    let totalFieldCount = 0
    let hitFieldCap = false

    const mergeShapeNodes = (
        pMap: ReadonlyMap<string, ProducedFieldAcc> | undefined,
        cMap: ReadonlyMap<string, ConsumedFieldAcc> | undefined,
        pathPrefix: readonly string[]
    ): { readonly record: Record<string, StructShapeFieldNode<StructShapeSite>>, readonly anyPartial: boolean } => {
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
        const record: Record<string, StructShapeFieldNode<StructShapeSite>> = {}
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
            const curPath = [...pathPrefix, k]
            const childRes = mergeShapeNodes(pf?.children, cf?.children, curPath)

            const produced: StructFieldPresence = pf?.presence ?? 'never'
            const consumed: StructFieldConsumption = cf?.consumed ?? 'never'
            const hasExistenceCheck = cf?.hasExistenceCheck === true
            const nodeTruncated = pf?.truncatedByDepth === true || cf?.truncatedByDepth === true

            const rawProducers = produced === 'never' ? [] : (pf?.sites ?? [])
            const rawReaders = consumed === 'never' ? [] : (cf?.readers ?? [])
            const rawChecks = !hasExistenceCheck ? [] : (cf?.existenceChecks ?? [])

            const nodeHasProducedPartial = (pf?.partialReasons.size ?? 0) > 0
            const nodeHasConsumedPartial = (cf?.partialReasons.size ?? 0) > 0
            if (nodeHasProducedPartial && pf != null) {
                for (const r of pf.partialReasons) {
                    producedReasons.add(r)
                }
            }
            if (nodeHasConsumedPartial && cf != null) {
                for (const r of cf.partialReasons) {
                    consumedReasons.add(r)
                }
            }

            const nodeStatus: FieldPathCompletenessStatus =
                nodeHasProducedPartial || nodeHasConsumedPartial || childRes.anyPartial
                    ? 'partial'
                    : 'complete'
            if (nodeStatus === 'partial') {
                anyPartial = true
            }

            Object.defineProperty(record, k, {
                value: {
                    name: k,
                    path: pathToKey(curPath),
                    produced,
                    consumed,
                    hasExistenceCheck,
                    status: nodeStatus,
                    ...(nodeTruncated ? { truncatedByDepth: true } : {}),
                    producerCount: rawProducers.length,
                    readerCount: rawReaders.length,
                    existenceCheckCount: rawChecks.length,
                    producers: sortAndCapSites(rawProducers, 3),
                    readers: sortAndCapSites(rawReaders, 3),
                    existenceChecks: sortAndCapSites(rawChecks, 2),
                    children: childRes.record
                },
                enumerable: true,
                writable: true,
                configurable: true
            })
        }
        return { record, anyPartial }
    }

    const assembled = mergeShapeNodes(producedTree.fields, consumedTree, [])
    if (hitFieldCap) {
        const capMsg = `Struct shape exceeded maximum returned field node cap (${MAX_SHAPE_FIELDS}).`
        producedReasons.add(capMsg)
        consumedReasons.add(capMsg)
    }

    const compareCandidates = (a: FieldPathUnresolvedCandidate, b: FieldPathUnresolvedCandidate): number => {
        const uriCmp = a.uri.localeCompare(b.uri)
        if (uriCmp !== 0) {
            return uriCmp
        }
        const lineCmp = a.range.start.line - b.range.start.line
        if (lineCmp !== 0) {
            return lineCmp
        }
        const charCmp = a.range.start.character - b.range.start.character
        if (charCmp !== 0) {
            return charCmp
        }
        const catCmp = a.category.localeCompare(b.category)
        if (catCmp !== 0) {
            return catCmp
        }
        const kindCmp = a.kind.localeCompare(b.kind)
        if (kindCmp !== 0) {
            return kindCmp
        }
        return a.expression.localeCompare(b.expression)
    }
    directUnresolved.sort(compareCandidates)
    workspaceUnlinkedUnresolved.sort(compareCandidates)

    const mergedUnresolved: FieldPathUnresolvedCandidate[] = []
    for (const u of directUnresolved) {
        dedupPushCandidate(mergedUnresolved, u)
    }
    for (const u of workspaceUnlinkedUnresolved) {
        dedupPushCandidate(mergedUnresolved, u)
    }
    const MAX_SHAPE_UNRESOLVED_CANDIDATES = 40
    const returnedCandidates = mergedUnresolved.slice(0, MAX_SHAPE_UNRESOLVED_CANDIDATES)

    const producedStatus: FieldPathCompletenessStatus = producedReasons.size === 0 ? 'complete' : 'partial'
    const consumedStatus: FieldPathCompletenessStatus = consumedReasons.size === 0 ? 'complete' : 'partial'
    const overallStatus: FieldPathCompletenessStatus =
        producedStatus === 'complete' &&
        consumedStatus === 'complete' &&
        mergedUnresolved.length === 0 &&
        !assembled.anyPartial
            ? 'complete'
            : 'partial'

    const normalizeReason = (r: string): string => {
        const single = r.replace(/\s+/g, ' ').trim()
        return single.length > 160 ? `${single.slice(0, 157)}...` : single
    }
    // Keep workspace and limit diagnostics, but quote candidates only from the returned sample.
    const summaryReasons = new Set([...producedReasons, ...consumedReasons])
    if (returnedCandidates.length < mergedUnresolved.length) {
        const sampledReasons = new Set(returnedCandidates.map(c => c.reason))
        for (const { reason } of mergedUnresolved) {
            if (!sampledReasons.has(reason)) {
                summaryReasons.delete(reason)
            }
        }
    }
    const allReasons = Array.from(new Set(Array.from(summaryReasons, normalizeReason)))
    const summaryReason = allReasons.length === 0
        ? (overallStatus === 'partial' ? 'Struct shape analysis completed with partial coverage.' : undefined)
        : allReasons.length <= 3
            ? allReasons.join(' ')
            : `${allReasons.slice(0, 3).join(' ')} (+${allReasons.length - 3} more)`

    return {
        status: overallStatus,
        reason: overallStatus === 'partial' ? summaryReason : undefined,
        workspaceScope: 'closed_world_indexed_workspace',
        query: {
            uri: canonicalTargetUri,
            range: selected.range,
            rootVariable: selected.rootVarName,
            prefixPath: selected.prefixPath,
            canonicalPrefix: pathToKey(selected.prefixPath),
            enclosingScope: selected.enclosingScope,
            origins: Array.from(producedTree.origins).sort()
        },
        producedStatus,
        consumedStatus,
        maxDepth,
        truncatedByDepth: producedTree.truncatedByDepth || consumedTruncatedByDepth,
        truncatedByFieldLimit: hitFieldCap,
        fieldCount: totalFieldCount,
        unresolvedCandidateCount: mergedUnresolved.length,
        sources: fieldSources(built.data, shapeSites(assembled.record), returnedCandidates),
        fields: assembled.record,
        unresolvedCandidates: returnedCandidates,
        failedFiles,
        skippedFiles
    }
}
