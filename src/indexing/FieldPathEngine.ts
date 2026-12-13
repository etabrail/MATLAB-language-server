// Copyright 2026 The MathWorks, Inc.

import { Position, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex from './FileInfoIndex'
import { ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import PathResolver from '../providers/navigation/PathResolver'
import {
    AssignLhsTarget,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    getCachedOrExtractFileFieldPathIR,
    KeyLiteralItem,
    ScopeFieldIR
} from './FieldPathExtractor'
import {
    ClassNameResolutionDeps,
    resolveStaticReceiverClass,
    StaticReceiverScopeContext
} from './StaticReceiverTypeResolver'
import {
    canonicalFileKey,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { findOpenDocumentByUri } from './CrossFileReferenceEngine'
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
    readonly unresolvedCandidates: readonly FieldPathUnresolvedCandidate[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface FieldPathEngineDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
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
}

interface RecordedAccess {
    readonly role: 'reader' | 'existence_check'
    readonly baseVersions: VersionSet
    readonly path: readonly string[]
    readonly occurrence: FieldPathOccurrence
    readonly rootVarName: string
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
    readonly persistentNodes = new Map<string, VersionId>() // `${scopeKey}::pers::${varName}` -> VersionId
    readonly forwardAdj = new Map<VersionId, Set<VersionId>>()
    readonly reverseAdj = new Map<VersionId, Set<VersionId>>()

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

    linkCallArgToParam (paramId: VersionId, argVersions: VersionSet): boolean {
        let incoming = this.paramIncomingArgs.get(paramId)
        if (incoming == null) {
            incoming = new Set()
            this.paramIncomingArgs.set(paramId, incoming)
        }
        let changed = false
        for (const v of argVersions) {
            if (!incoming.has(v)) {
                incoming.add(v)
                this.addEdge(v, paramId)
                changed = true
            }
        }
        return changed
    }

    addTaint (versions: VersionSet, taint: NodeTaint): void {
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
                t.range.start.line === taint.range.start.line &&
                t.range.start.character === taint.range.start.character &&
                t.reason === taint.reason
            )
            if (!dup) {
                list.push(taint)
            }
        }
    }

    /**
     * Projects `baseSet` along `prefix` with exact-prefix precedence (never resurrecting overwritten
     * fields, re-rooting strict-descendant writes and kills, and preserving dynamic nodes & branches).
     */
    projectVersions (
        baseSet: VersionSet,
        prefix: readonly string[],
        uri: string,
        range: Range,
        seen: Set<string> = new Set()
    ): VersionSet {
        if (prefix.length === 0 || baseSet.size === 0) {
            return baseSet
        }
        const result = new Set<VersionId>()

        for (const id of baseSet) {
            const memoKey = `${id}|${pathToKey(prefix)}`
            if (seen.has(memoKey)) {
                continue
            }
            seen.add(memoKey)

            const node = this.nodes.get(id)
            if (node == null) {
                continue
            }

            switch (node.kind) {
                case 'struct_literal': {
                    const head = prefix[0]
                    const child = node.fields.get(head)
                    if (child != null && child.size > 0) {
                        const sub = prefix.length === 1
                            ? child
                            : this.projectVersions(child, prefix.slice(1), uri, range, seen)
                        for (const s of sub) {
                            result.add(s)
                        }
                    } else {
                        const projId = this.addNode({
                            kind: 'project',
                            id: this.allocId('proj'),
                            base: new Set([id]),
                            prefix,
                            uri,
                            range
                        })
                        result.add(projId)
                    }
                    break
                }
                case 'write': {
                    if (pathsEqual(node.path, prefix)) {
                        // Exact-prefix RHS takes precedence — NEVER merge with prev!
                        for (const r of node.rhs) {
                            result.add(r)
                        }
                    } else if (isPathPrefix(node.path, prefix)) {
                        // Ancestor write replaces the whole subtree under node.path
                        const rem = prefix.slice(node.path.length)
                        const sub = this.projectVersions(node.rhs, rem, uri, range, seen)
                        for (const s of sub) {
                            result.add(s)
                        }
                    } else if (isPathPrefix(prefix, node.path)) {
                        // Strict descendant write -> re-root over projected prev
                        const rem = node.path.slice(prefix.length)
                        const projPrev = this.projectVersions(node.prev, prefix, uri, range, seen)
                        const rerootId = this.addNode({
                            kind: 'write',
                            id: this.allocId('wr_proj'),
                            prev: projPrev,
                            path: rem,
                            occurrence: node.occurrence,
                            rhs: node.rhs
                        })
                        result.add(rerootId)
                    } else {
                        const sub = this.projectVersions(node.prev, prefix, uri, range, seen)
                        for (const s of sub) {
                            result.add(s)
                        }
                    }
                    break
                }
                case 'kill': {
                    if (isPathPrefix(node.path, prefix)) {
                        // Exact or ancestor kill stops projection on this branch!
                    } else if (isPathPrefix(prefix, node.path)) {
                        // Strict descendant kill -> re-root symmetrically with descendant writes!
                        const rem = node.path.slice(prefix.length)
                        const projPrev = this.projectVersions(node.prev, prefix, uri, range, seen)
                        const rerootKill = this.addNode({
                            kind: 'kill',
                            id: this.allocId('kill_proj'),
                            prev: projPrev,
                            path: rem,
                            uri: node.uri,
                            range: node.range,
                            reason: node.reason
                        })
                        result.add(rerootKill)
                    } else {
                        const sub = this.projectVersions(node.prev, prefix, uri, range, seen)
                        for (const s of sub) {
                            result.add(s)
                        }
                    }
                    break
                }
                case 'dynamic_write': {
                    const projPrev = this.projectVersions(node.prev, prefix, uri, range, seen)
                    if (pathScopeOverlaps(node.pathScope, prefix)) {
                        const dynId = this.addNode({
                            kind: 'dynamic_write',
                            id: this.allocId('dynwr_proj'),
                            prev: projPrev,
                            sourceVersions: node.sourceVersions,
                            keyExpr: node.keyExpr,
                            uri: node.uri,
                            range: node.range,
                            pathScope: { kind: 'all' },
                            kindTag: node.kindTag,
                            reason: node.reason
                        })
                        result.add(dynId)
                    } else {
                        for (const s of projPrev) {
                            result.add(s)
                        }
                    }
                    break
                }
                case 'dynamic_kill': {
                    const projPrev = this.projectVersions(node.prev, prefix, uri, range, seen)
                    if (pathScopeOverlaps(node.pathScope, prefix)) {
                        const dynId = this.addNode({
                            kind: 'dynamic_kill',
                            id: this.allocId('dynkill_proj'),
                            prev: projPrev,
                            keyExpr: node.keyExpr,
                            uri: node.uri,
                            range: node.range,
                            pathScope: { kind: 'all' },
                            reason: node.reason
                        })
                        result.add(dynId)
                    } else {
                        for (const s of projPrev) {
                            result.add(s)
                        }
                    }
                    break
                }
                case 'branch_join': {
                    const projectedBranches: VersionSet[] = []
                    for (const br of node.branches) {
                        const pb = this.projectVersions(br, prefix, uri, range, new Set(seen))
                        if (pb.size > 0) {
                            projectedBranches.push(pb)
                        }
                    }
                    if (projectedBranches.length === 1) {
                        for (const s of projectedBranches[0]) {
                            result.add(s)
                        }
                    } else if (projectedBranches.length > 1) {
                        const joinId = this.addNode({
                            kind: 'branch_join',
                            id: this.allocId('join_proj'),
                            branches: projectedBranches
                        })
                        result.add(joinId)
                    }
                    break
                }
                default: {
                    const projId = this.addNode({
                        kind: 'project',
                        id: this.allocId('proj'),
                        base: new Set([id]),
                        prefix,
                        uri,
                        range
                    })
                    result.add(projId)
                    break
                }
            }
        }

        return result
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
        memo: Map<VersionId, VersionSet> = new Map()
    ): VersionSet {
        const out = new Set<VersionId>()
        for (const id of rootSet) {
            const sub = this.instantiateNode(id, calleeScopeKey, callerArgs, callSiteId, uri, range, memo, new Set())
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
        visiting: Set<VersionId>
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
                const sub = this.instantiateNode(item, calleeScopeKey, callerArgs, callSiteId, uri, range, memo, visiting)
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
                    res = new Set([this.addNode({ kind: 'branch_join', id: this.allocId('join_i'), branches: nextBranches })])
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
            default:
                break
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
        const distinctBranches: VersionSet[] = []
        for (const e of envs) {
            const vs = e.get(v)
            if (vs != null && vs.size > 0) {
                if (!distinctBranches.some(b => setsEqual(b, vs))) {
                    distinctBranches.push(vs)
                }
            }
        }
        if (distinctBranches.length === 1) {
            joined.set(v, new Set(distinctBranches[0]))
        } else if (distinctBranches.length > 1) {
            const joinId = graph.addNode({
                kind: 'branch_join',
                id: graph.allocId('join'),
                branches: distinctBranches
            })
            joined.set(v, new Set([joinId]))
        }
    }
    return joined
}

interface ExecResult {
    readonly env: VarEnv
    readonly terminated: boolean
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

export async function findFieldPathUsages (
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsagesWithStatusResult> {
    const {
        targetUri,
        position,
        eligibleKeys,
        failedFiles,
        skippedFiles,
        discoveryError,
        missingReleaseEnv,
        deps
    } = options

    const canonicalTargetUri = toCanonicalFileUri(targetUri)
    const targetKey = canonicalFileKey(canonicalTargetUri)

    // 1. Extract cached FileFieldPathIR for every eligible indexed workspace file
    const fileIRs = new Map<string, FileFieldPathIR>()
    const allScopesByKey = new Map<string, ScopeFieldIR>()
    const scopesByFileKey = new Map<string, ScopeFieldIR[]>()
    const allWorkspaceSyntaxIssues: FieldPathUnresolvedCandidate[] = []

    const keysToScan = new Set<string>(eligibleKeys)
    keysToScan.add(targetKey)

    for (const key of keysToScan) {
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
            continue
        }
        let sourceText = entry.normalizedSourceText
        if (sourceText == null) {
            const openDoc = findOpenDocumentByUri(deps.documentManager, entry.uri)
            if (openDoc != null) {
                sourceText = normalizeMatlabSourceText(openDoc.getText())
            }
        }
        if (sourceText == null) {
            continue
        }
        const fsPath = tryGetNormalizedFsPath(entry.uri) ?? entry.uri
        const ir = getCachedOrExtractFileFieldPathIR(entry.codeInfo, sourceText, fsPath, deps.inheritNestedImports)
        fileIRs.set(key, ir)
        scopesByFileKey.set(key, [...ir.scopes])
        for (const sc of ir.scopes) {
            allScopesByKey.set(sc.scopeKey, sc)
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

    const targetIR = fileIRs.get(targetKey)
    if (targetIR == null) {
        return makeUnsupportedResult(
            `Target file is not indexed or has no source text: ${canonicalTargetUri}`,
            failedFiles,
            skippedFiles
        )
    }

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

    // 2. Pre-resolve all direct workspace calls (cached per (callerUri, calleeExpr))
    const callResolveCache = new Map<string, ScopeFieldIR | 'external' | 'ambiguous'>()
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
            const res = await deps.pathResolver.resolvePathDetailed(expr, callerScope.uri, '')
            if (res.status === 'resolved' && deps.isUriInWorkspace(res.uri)) {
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
                collectCallsInStmts(s.body, localVars, out)
            } else if (s.kind === 'try_catch') {
                collectCallsInStmts(s.tryBody, localVars, out)
                if (s.catchBody != null) {
                    collectCallsInStmts(s.catchBody, localVars, out)
                }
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
            if ((cname === 'error' || cname === 'rethrow') && !sc.shadowedBuiltins.has(cname)) {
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
    ): { readonly alwaysThrows: boolean, readonly mayReturn: boolean } => {
        let sawMayReturn = false
        for (const stmt of stmts) {
            if (stmt.kind === 'return') {
                return { alwaysThrows: false, mayReturn: true }
            }
            if (stmt.kind === 'expr' && isDirectAlwaysThrowExprCrossFile(sc, stmt.expr)) {
                return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
            }
            if ((stmt.kind === 'assign' || stmt.kind === 'multi_assign') && isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
            }
            if (stmt.kind === 'branch') {
                const bOutcomes = stmt.branches.map(b => analyzeBlockThrowOutcomeCrossFile(sc, b.body))
                const branchAlwaysThrows = stmt.hasElseOrOtherwise && bOutcomes.length > 0 && bOutcomes.every(o => o.alwaysThrows)
                const branchMayReturn = bOutcomes.some(o => o.mayReturn)
                if (branchAlwaysThrows) {
                    return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
                }
                if (branchMayReturn) {
                    sawMayReturn = true
                }
            } else if (stmt.kind === 'loop') {
                const bodyOutcome = analyzeBlockThrowOutcomeCrossFile(sc, stmt.body)
                if (bodyOutcome.mayReturn) {
                    sawMayReturn = true
                }
            } else if (stmt.kind === 'try_catch') {
                const tryOutcome = analyzeBlockThrowOutcomeCrossFile(sc, stmt.tryBody)
                const catchOutcome = stmt.catchBody != null
                    ? analyzeBlockThrowOutcomeCrossFile(sc, stmt.catchBody)
                    : null
                if (tryOutcome.alwaysThrows && catchOutcome?.alwaysThrows === true) {
                    return { alwaysThrows: !sawMayReturn, mayReturn: sawMayReturn }
                }
                if (tryOutcome.mayReturn || catchOutcome?.mayReturn === true) {
                    sawMayReturn = true
                }
            }
        }
        return { alwaysThrows: false, mayReturn: sawMayReturn }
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
    let unlinkedAccesses: UnlinkedAccessRecord[] = []
    const scopeCallerEvalTainted = new Set<string>()
    const scopeBaseEvalTainted = new Set<string>()
    const persistentArgDependentGuards = new Set<string>()
    const nonConvergedScopes = new Set<string>()
    const recursiveCycleScopes = new Set<string>()
    const helperCalledUnspecialized = new Set<string>()

    const describeVersionSetSig = (g: VersionGraph, vs: VersionSet, depth = 0): string => {
        if (vs.size === 0 || depth > 3) {
            return ''
        }
        const parts: string[] = []
        for (const id of vs) {
            const n = g.nodes.get(id)
            if (n == null) {
                continue
            }
            switch (n.kind) {
                case 'struct_literal':
                    parts.push(`sl:${n.label}:${Array.from(n.fields.keys()).sort().join(',')}`)
                    break
                case 'param':
                    parts.push(`p:${n.scopeKey}:${n.paramIndex}`)
                    break
                case 'write':
                    parts.push(`w:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1)})`)
                    break
                case 'kill':
                    parts.push(`k:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1)})`)
                    break
                case 'copy':
                    parts.push(`c(${describeVersionSetSig(g, n.from, depth + 1)})`)
                    break
                case 'project':
                    parts.push(`pr:${n.prefix.join('.')}(${describeVersionSetSig(g, n.base, depth + 1)})`)
                    break
                case 'call_return':
                    parts.push(`r:${n.calleeScopeKey}:${n.outputIndex}(${describeVersionSetSig(g, n.body, depth + 1)})`)
                    break
                case 'persistent':
                    parts.push(`ps:${n.varName}:${n.mode}(${describeVersionSetSig(g, n.init, depth + 1)})`)
                    break
                case 'branch_join':
                    parts.push(`bj[${n.branches.map(b => describeVersionSetSig(g, b, depth + 1)).sort().join('|')}]`)
                    break
                case 'dynamic_write':
                    parts.push(`dw:${n.keyExpr}`)
                    break
                case 'dynamic_kill':
                    parts.push(`dk:${n.keyExpr}`)
                    break
                case 'dynamic_project':
                    parts.push(`dp:${n.keyExpr}`)
                    break
                case 'unknown':
                    parts.push(`u:${n.originClass}`)
                    break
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
        const iterUnlinked: UnlinkedAccessRecord[] = []
        const dirtyScopes = new Set<string>()
        let changed = false

        const isRecordable = recordSites
        // Pre-compute symbolic output summaries in the current iterGraph on demand (memoized per scopeKey)
        const currentIterSummaries = new Map<string, { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean }>()

        const evaluateScope = (
            sc: ScopeFieldIR,
            argBindings: readonly VersionSet[] | null,
            keySubst: ReadonlyMap<string, KeyLiteralItem> | null,
            helperContext: { readonly helperName: string, readonly callSiteUri: string, readonly callSiteRange: Range, readonly callSiteExpr: string } | null,
            callStack: ReadonlySet<string>,
            specializationDepth: number
        ): { readonly outputs: VersionSet[], readonly callerEvalMutated: boolean, readonly baseEvalMutated: boolean } => {
            const isUnspecializedLocalHelper =
                helperContext == null &&
                sc.keyParamIndices.length > 0 &&
                !sc.isPrimaryFunction &&
                !sc.isClassMethod &&
                !sc.isScriptGlobal &&
                !helperCalledUnspecialized.has(sc.scopeKey)
            const specializedKeyParamNames = new Set<string>(
                isUnspecializedLocalHelper
                    ? sc.keyParamIndices
                        .map(idx => sc.inputParams[idx])
                        .filter((n): n is string => n != null)
                    : []
            )
            const emitUnlinkedHere = isRecordable && !isUnspecializedLocalHelper
            const env: VarEnv = new Map()
            const returnExitEnvs: VarEnv[] = []
            let callerEvalMutated = sc.hasCallerWorkspaceMutation
            let baseEvalMutated = sc.hasBaseWorkspaceMutation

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
                        return getVar(expr.name, expr.range)
                    }
                    case 'dotted_access': {
                        const rootVs = getVar(expr.rootName, expr.componentRanges[0])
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
                        const subst = expr.keyVarName != null ? keySubst?.get(expr.keyVarName) : undefined
                        if (subst != null) {
                            const rootName = expr.base.kind === 'var'
                                ? expr.base.name
                                : (expr.base.kind === 'dotted_access' ? expr.base.rootName : '<expr>')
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
                        if (expr.literalKeys != null) {
                            for (const lk of expr.literalKeys) {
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
                                emitExistenceCheck(baseVs, [lk.key], rootName, lk.range, expr.rawText, conditional)
                            }
                        } else {
                            const subst = expr.keyVarName != null ? keySubst?.get(expr.keyVarName) : undefined
                            if (subst != null) {
                                emitExistenceCheck(baseVs, [subst.key], rootName, subst.range, expr.rawText, conditional)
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
                        const subst = expr.keyVarName != null ? keySubst?.get(expr.keyVarName) : undefined
                        if (subst != null) {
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
                        if (resolvedLiteralPath == null && keySubst != null && keyArgExprs.length > 0) {
                            const substPath: KeyLiteralItem[] = []
                            let allResolved = true
                            for (const kArg of keyArgExprs) {
                                if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                                    substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                                } else if (kArg.kind === 'var') {
                                    const substItem = keySubst.get(kArg.name)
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

                        if (resolvedLiteralPath != null && resolvedLiteralPath.length > 0) {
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
                            if (!viaSubst) {
                                for (let i = 0; i < resolvedLiteralPath.length; i++) {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: resolvedLiteralPath[i].range,
                                        rootVarName: expr.base.kind === 'var' ? expr.base.name : '<expr>',
                                        path: path.slice(0, i + 1),
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'write',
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
                        if (resolvedLiteralPath == null && keySubst != null && keyArgExprs.length > 0) {
                            const substPath: KeyLiteralItem[] = []
                            let allResolved = true
                            for (const kArg of keyArgExprs) {
                                if (kArg.kind === 'literal' && kArg.scalarType === 'string' && kArg.stringValue != null) {
                                    substPath.push({ key: kArg.stringValue, range: kArg.innerRange ?? kArg.range })
                                } else if (kArg.kind === 'var') {
                                    const substItem = keySubst.get(kArg.name)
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

                        if (resolvedLiteralPath != null && resolvedLiteralPath.length > 0) {
                            const path = resolvedLiteralPath.map(k => k.key)
                            const lastKey = resolvedLiteralPath[resolvedLiteralPath.length - 1]
                            if (!viaSubst) {
                                for (let i = 0; i < resolvedLiteralPath.length; i++) {
                                    recordSiteIfTargetFile({
                                        uri: sc.uri,
                                        range: resolvedLiteralPath[i].range,
                                        rootVarName: rootName,
                                        path: path.slice(0, i + 1),
                                        enclosingScope: sc.qualifiedName,
                                        scopeKey: sc.scopeKey,
                                        cursorKind: 'read',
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
                    return Array.from({ length: outCount }, () => new Set([
                        iterGraph.addNode({
                            kind: 'unknown',
                            id: iterGraph.allocId('cycle_ret'),
                            uri: sc.uri,
                            range: callExpr.range,
                            originClass: 'dependent_external_api',
                            inputVersions: allInputs,
                            reason
                        })
                    ]))
                }

                // Parametric 1-level literal-key helper specialization (e.g., `getField`, `copyConfiguredKnobs`)
                if (callee.keyParamIndices.length > 0 && specializationDepth < 1) {
                    const literalSubst = new Map<string, KeyLiteralItem>()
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

                    if (allKeyParamsLiteral && literalSubst.size > 0) {
                        // Also link non-key caller arguments to callee's symbolic ParamVersion nodes so
                        // queries placed directly on static accesses inside a mixed helper still see callers!
                        if (!isUnspecializedLocalHelper) {
                            for (let k = 0; k < Math.min(argVersions.length, callee.inputParams.length); k++) {
                                const pName = callee.inputParams[k]
                                if (pName != null && !callee.keyParamIndices.includes(k) && argVersions[k].size > 0) {
                                    const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                                    iterGraph.linkCallArgToParam(paramId, argVersions[k])
                                    const edgeSig = `${callSiteId}|${k}|${describeVersionSetSig(iterGraph, argVersions[k])}`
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

                        const nextStack = new Set(callStack)
                        nextStack.add(callee.scopeKey)
                        const specRes = evaluateScope(
                            callee,
                            argVersions,
                            literalSubst,
                            {
                                helperName: callee.qualifiedName,
                                callSiteUri: sc.uri,
                                callSiteRange: callExpr.range,
                                callSiteExpr: callExpr.rawText
                            },
                            nextStack,
                            specializationDepth + 1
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
                    if (callee.keyParamIndices.length > 0) {
                        helperCalledUnspecialized.add(callee.scopeKey)
                    }
                    for (let k = 0; k < Math.min(argVersions.length, callee.inputParams.length); k++) {
                        const pName = callee.inputParams[k]
                        if (pName != null && argVersions[k].size > 0) {
                            const paramId = iterGraph.getOrCreateParam(callee.scopeKey, k, `${callee.qualifiedName}#param[${k}](${pName})`)
                            iterGraph.linkCallArgToParam(paramId, argVersions[k])
                            const edgeSig = `${callSiteId}|${k}|${describeVersionSetSig(iterGraph, argVersions[k])}`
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
                    curCalleeSummary = evaluateScope(callee, null, null, null, nextStack, specializationDepth)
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
                        callExpr.range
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
                        curEnv.set(lhs.name, new Set([cpId]))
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
                        for (let i = 0; i < lhs.path.length; i++) {
                            recordSiteIfTargetFile({
                                uri: sc.uri,
                                range: lhs.componentRanges[i + 1],
                                rootVarName: lhs.rootName,
                                path: lhs.path.slice(0, i + 1),
                                enclosingScope: sc.qualifiedName,
                                scopeKey: sc.scopeKey,
                                cursorKind: 'write',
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
                        const subst = lhs.keyVarName != null && lhs.hasTrailingDynamicOrIndex !== true ? keySubst?.get(lhs.keyVarName) : undefined
                        if (subst != null) {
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
                        const n = iterGraph.nodes.get(id)
                        if (n == null) {
                            continue
                        }
                        switch (n.kind) {
                            case 'struct_literal':
                                parts.push(`sl:${n.label}:${Array.from(n.fields.entries()).map(([k, fv]) => `${k}=${walkSig(fv, d + 1)}`).sort().join(',')}`)
                                break
                            case 'param':
                                parts.push(`p:${n.scopeKey}:${n.paramIndex}`)
                                break
                            case 'write':
                                parts.push(`w:${n.path.join('.')}(${walkSig(n.prev, d + 1)}|${walkSig(n.rhs, d + 1)})`)
                                break
                            case 'kill':
                                parts.push(`k:${n.path.join('.')}(${walkSig(n.prev, d + 1)})`)
                                break
                            case 'copy':
                                parts.push(`c(${walkSig(n.from, d + 1)})`)
                                break
                            case 'project':
                                parts.push(`pr:${n.prefix.join('.')}(${walkSig(n.base, d + 1)})`)
                                break
                            case 'call_return':
                                parts.push(`r:${n.calleeScopeKey}:${n.outputIndex}(${walkSig(n.body, d + 1)})`)
                                break
                            case 'persistent':
                                parts.push(`ps:${n.varName}:${n.mode}(${walkSig(n.init, d + 1)})`)
                                break
                            case 'branch_join':
                                parts.push(`bj[${n.branches.map(b => walkSig(b, d + 1)).sort().join('|')}]`)
                                break
                            case 'dynamic_write':
                                parts.push(`dw:${n.keyExpr}(${walkSig(n.prev, d + 1)})`)
                                break
                            case 'dynamic_kill':
                                parts.push(`dk:${n.keyExpr}(${walkSig(n.prev, d + 1)})`)
                                break
                            case 'dynamic_project':
                                parts.push(`dp:${n.keyExpr}(${walkSig(n.base, d + 1)})`)
                                break
                            case 'unknown':
                                parts.push(`u:${n.originClass}`)
                                break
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
                const breakEnvs: VarEnv[] = []
                const continueEnvs: VarEnv[] = []
                const throwEnvs: VarEnv[] = []

                for (const stmt of stmts) {
                    if (captureThrowPoints) {
                        throwEnvs.push(cloneEnv(curEnv))
                    }
                    switch (stmt.kind) {
                        case 'return': {
                            attachScopeTaints(curEnv)
                            returnExitEnvs.push(cloneEnv(curEnv))
                            return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                        }
                        case 'break': {
                            breakEnvs.push(cloneEnv(curEnv))
                            return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                        }
                        case 'continue': {
                            continueEnvs.push(cloneEnv(curEnv))
                            return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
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
                            evalExpr(stmt.expr, conditional, curEnv)
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.expr)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                            }
                            break
                        }
                        case 'assign': {
                            const rhsVs = evalExpr(stmt.rhs, conditional, curEnv)
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                            }
                            applyAssignTarget(stmt.lhs, rhsVs, stmt.rawText, conditional, curEnv)
                            break
                        }
                        case 'multi_assign': {
                            let outs: VersionSet[]
                            if (stmt.rhs.kind === 'call') {
                                outs = evalCallExpr(stmt.rhs, conditional, curEnv, stmt.targets.length)
                            } else {
                                const single = evalExpr(stmt.rhs, conditional, curEnv)
                                outs = [single]
                            }
                            if (isDirectAlwaysThrowExprCrossFile(sc, stmt.rhs)) {
                                throwEnvs.push(cloneEnv(curEnv))
                                return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                            }
                            for (let i = 0; i < stmt.targets.length; i++) {
                                applyAssignTarget(stmt.targets[i], outs[i] ?? new Set(), stmt.rawText, conditional, curEnv)
                            }
                            break
                        }
                        case 'branch': {
                            if (stmt.switchExpr != null) {
                                evalExpr(stmt.switchExpr, conditional, curEnv)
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
                            for (const br of stmt.branches) {
                                const brEnv = cloneEnv(curEnv)
                                if (br.condExpr != null) {
                                    evalExpr(br.condExpr, true, brEnv)
                                }
                                const brRes = execStmts(br.body, brEnv, true, captureThrowPoints)
                                breakEnvs.push(...brRes.breakEnvs)
                                continueEnvs.push(...brRes.continueEnvs)
                                throwEnvs.push(...brRes.throwEnvs)
                                if (!brRes.terminated) {
                                    allTerminated = false
                                    liveBranchEnvs.push(brRes.env)
                                }
                            }
                            if (!stmt.hasElseOrOtherwise) {
                                // Implicit fallthrough when condition is false
                                liveBranchEnvs.push(cloneEnv(curEnv))
                            }
                            if (allTerminated) {
                                return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                            }
                            curEnv = joinEnvs(liveBranchEnvs, iterGraph)
                            break
                        }
                        case 'loop': {
                            if (stmt.iterOrCondExpr != null) {
                                evalExpr(stmt.iterOrCondExpr, true, curEnv)
                            }
                            // Bounded fixed-point iteration over loop-carried environments with break/continue separation!
                            const MAX_LOOP_ITERS = 4
                            const preLoopEnv = cloneEnv(curEnv)
                            let loopEntry = cloneEnv(curEnv)
                            const loopBreakEnvs: VarEnv[] = []
                            const loopExitCandidates: VarEnv[] = [preLoopEnv]
                            let loopConverged = false

                            for (let lIter = 0; lIter < MAX_LOOP_ITERS; lIter++) {
                                const bodyStart = cloneEnv(loopEntry)
                                if (stmt.loopVar != null) {
                                    bodyStart.delete(stmt.loopVar)
                                }
                                const bodyRes = execStmts(stmt.body, bodyStart, true, captureThrowPoints)
                                throwEnvs.push(...bodyRes.throwEnvs)
                                loopBreakEnvs.push(...bodyRes.breakEnvs)

                                const backEdges: VarEnv[] = [...bodyRes.continueEnvs]
                                if (!bodyRes.terminated) {
                                    backEdges.push(bodyRes.env)
                                    loopExitCandidates.push(bodyRes.env)
                                }
                                if (backEdges.length === 0) {
                                    loopConverged = true
                                    break
                                }
                                const nextEntry = joinEnvs([preLoopEnv, ...backEdges], iterGraph)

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

                            const allLoopExits = [...loopExitCandidates, ...loopBreakEnvs]
                            curEnv = joinEnvs(allLoopExits, iterGraph)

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
                            breakEnvs.push(...tryRes.breakEnvs)
                            continueEnvs.push(...tryRes.continueEnvs)
                            if (!tryRes.terminated) {
                                exitEnvs.push(tryRes.env)
                            }
                            if (stmt.catchBody != null) {
                                const catchEntrySources: VarEnv[] = [preTry, ...tryRes.throwEnvs]
                                if (!tryRes.terminated) {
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
                                if (!catchRes.terminated) {
                                    exitEnvs.push(catchRes.env)
                                }
                            } else {
                                throwEnvs.push(...tryRes.throwEnvs)
                            }
                            if (exitEnvs.length === 0) {
                                return { env: curEnv, terminated: true, breakEnvs, continueEnvs, throwEnvs }
                            }
                            curEnv = joinEnvs(exitEnvs, iterGraph)
                            break
                        }
                    }
                }
                return { env: curEnv, terminated: false, breakEnvs, continueEnvs, throwEnvs }
            }

            const finalRes = execStmts(sc.statements, env, false)
            if (!finalRes.terminated) {
                attachScopeTaints(finalRes.env)
                returnExitEnvs.push(finalRes.env)
            }

            const mergedExit = joinEnvs(returnExitEnvs, iterGraph)
            const outputs: VersionSet[] = sc.outputParams.map(outName => {
                if (outName == null) {
                    return new Set<VersionId>()
                }
                return mergedExit.get(outName) ?? new Set<VersionId>()
            })
            return { outputs, callerEvalMutated, baseEvalMutated }
        }

        for (const sc of allScopesByKey.values()) {
            let res = currentIterSummaries.get(sc.scopeKey)
            if (res == null) {
                res = evaluateScope(sc, null, null, null, new Set([sc.scopeKey]), 0)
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

        graph = iterGraph
        summaries = nextSummaries
        prevCallEdgeSigs = iterCallEdgeSigs
        if (isRecordable) {
            recordedAccesses = iterAccesses
            recordedCursors = iterCursors
            unlinkedAccesses = iterUnlinked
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
    const selected = matchingCursors[0]

    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedResult(
            selected.unsupportedReason ?? 'Selected target is not supported for static struct field-path analysis.',
            failedFiles,
            skippedFiles
        )
    }

    // 5. Reject non-struct class receivers via shared StaticReceiverTypeResolver!
    if (selected.rootVarName !== '<struct>' && selected.rootVarName !== '<expr>') {
        const targetScopeIR = allScopesByKey.get(selected.scopeKey)
        if (targetScopeIR != null) {
            const ownedScopeContexts: StaticReceiverScopeContext[] = targetIR.scopes.map(s => ({
                scope: s.scope,
                scopeKey: s.scopeKey,
                importTable: s.importTable,
                parentFunctionScopes: s.parentFunctionScopes,
                parentImportTables: s.parentFunctionScopes.map(() => targetIR.scopes[0].importTable)
            }))
            const curCtx = ownedScopeContexts.find(c => c.scopeKey === selected.scopeKey)
            if (curCtx != null) {
                const classDeps: ClassNameResolutionDeps = {
                    fileInfoIndex: deps.fileInfoIndex,
                    pathResolver: deps.pathResolver,
                    documentManager: deps.documentManager,
                    externalMetadataProvider: deps.externalMetadataProvider,
                    pathEpoch: deps.pathEpoch,
                    isUriInWorkspace: deps.isUriInWorkspace
                }
                const receiverClass = await resolveStaticReceiverClass(
                    selected.rootVarName,
                    curCtx,
                    targetIR.codeInfo,
                    canonicalTargetUri,
                    targetIR.sourceIndex,
                    ownedScopeContexts,
                    classDeps
                )
                if (
                    (receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class') &&
                    receiverClass.qualifiedName.toLowerCase() !== 'struct'
                ) {
                    return makeUnsupportedResult(
                        `Target is an object property or method of class "${receiverClass.qualifiedName}", not a struct field; use find_declaration or find_referencing_symbols instead.`,
                        failedFiles,
                        skippedFiles
                    )
                }
            }
        }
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
    let backwardHasUncertainFieldPresence = false

    const walkBackwardProducers = (nodeId: VersionId, path: readonly string[]): void => {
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
    const backVpAnchors: Array<{ readonly nodeId: VersionId, readonly path: readonly string[] }> = []

    const walkBackwardVersionPreserving = (nodeId: VersionId, path: readonly string[]): void => {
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

        switch (node.kind) {
            case 'write':
                if (pathsOverlap(node.path, path)) {
                    // Stop at EVERY overlapping write (ancestor, exact, OR descendant)!
                    // Record this node itself as a forward anchor ONLY if it is exact (the selected value's direct writer).
                    if (pathsEqual(node.path, path)) {
                        backVpAnchors.push({ nodeId, path })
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
            default:
                break
        }
    }

    // Separate forward version-preserving walk
    const fwdVpVisited = new Set<string>()
    const walkForwardVersionPreserving = (nodeId: VersionId, path: readonly string[]): void => {
        const key = `${nodeId}|${pathToKey(path)}`
        if (fwdVpVisited.has(key)) {
            return
        }
        fwdVpVisited.add(key)
        addToSlice(nodeId, path)
        collectSliceNodeTaints(nodeId, path)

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
                    walkForwardVersionPreserving(childId, path)
                    break
                case 'param':
                    if (graph.paramIncomingArgs.get(childId)?.has(nodeId) === true) {
                        walkForwardVersionPreserving(childId, path)
                    }
                    break
                case 'persistent':
                    if (child.mode === 'init_once') {
                        walkForwardVersionPreserving(childId, path)
                    }
                    break
                case 'struct_literal': {
                    // Parent struct wraps this value under one of its fields
                    for (const [fieldName, fv] of child.fields.entries()) {
                        if (fv.has(nodeId)) {
                            walkForwardVersionPreserving(childId, [fieldName, ...path])
                        }
                    }
                    break
                }
                case 'project': {
                    if (isPathPrefix(child.prefix, path)) {
                        walkForwardVersionPreserving(childId, path.slice(child.prefix.length))
                    } else if (isPathPrefix(path, child.prefix)) {
                        // Querying an intermediate struct, e.g. `cfg.jammer`, and code extracts `cfg.jammer.follower`:
                        // propagate with remaining `[]` to capture descendant accesses
                        walkForwardVersionPreserving(childId, [])
                    }
                    break
                }
                case 'write': {
                    // If this node is the RHS of `parent.k = node`, track under `[...child.path, ...path]`
                    if (child.rhs.has(nodeId) && !child.prev.has(nodeId)) {
                        walkForwardVersionPreserving(childId, [...child.path, ...path])
                    } else if (child.prev.has(nodeId)) {
                        // STOP at EVERY overlapping write (ancestor, exact, OR descendant)!
                        if (pathsOverlap(child.path, path)) {
                            break
                        }
                        // Strictly disjoint write: version of `path` is preserved!
                        walkForwardVersionPreserving(childId, path)
                    }
                    break
                }
                case 'kill': {
                    // STOP at EVERY overlapping kill (ancestor, exact, OR descendant)!
                    if (pathsOverlap(child.path, path)) {
                        break
                    }
                    walkForwardVersionPreserving(childId, path)
                    break
                }
                case 'dynamic_write':
                case 'dynamic_kill': {
                    // Treat overlapping dynamic mutation as a non-traversable taint boundary for readers/existence checks
                    if (pathScopeOverlaps(child.pathScope, path)) {
                        const kindTag: FieldPathUnresolvedKind = child.kind === 'dynamic_write' ? child.kindTag : 'dynamic_rmfield'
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
        seen: Set<string> = new Set()
    ): boolean => {
        if (baseSet.size === 0) {
            return false
        }
        const pathKey = isDynamic ? '*' : accessPath.join('.')
        for (const id of baseSet) {
            const visitKey = `${id}|${pathKey}`
            if (seen.has(visitKey)) {
                continue
            }
            seen.add(visitKey)
            const node = graph.nodes.get(id)
            if (node == null) {
                return false
            }
            if (slicePairs.has(id) || backwardOriginNodes.has(id) || backwardVisitedNodes.has(id)) {
                continue // Already accounted for in primary slice / backward cone
            }
            if (node.kind === 'struct_literal') {
                if (isDynamic || accessPath.length === 0) {
                    let allFieldsDisjoint = true
                    for (const fv of node.fields.values()) {
                        if (fv.size > 0 && !isProvenDisjointBase(fv, [], true, seen)) {
                            allFieldsDisjoint = false
                            break
                        }
                    }
                    if (allFieldsDisjoint) {
                        continue
                    }
                    return false
                }
                const firstSeg = accessPath[0]
                const fieldVal = node.fields.get(firstSeg)
                if (fieldVal == null || fieldVal.size === 0 || isProvenDisjointBase(fieldVal, accessPath.slice(1), false, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'unknown' && node.originClass === 'independent_external_api') {
                continue
            }
            if (node.kind === 'copy') {
                if (isProvenDisjointBase(node.from, accessPath, isDynamic, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'project') {
                const nextPath = [...node.prefix, ...accessPath]
                if (isProvenDisjointBase(node.base, nextPath, isDynamic, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'dynamic_project') {
                if (isProvenDisjointBase(node.base, [], true, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'write') {
                if (isDynamic || accessPath.length === 0) {
                    const prevOk = node.prev.size === 0 || isProvenDisjointBase(node.prev, [], true, seen)
                    const rhsOk = node.rhs.size === 0 || isProvenDisjointBase(node.rhs, [], true, seen)
                    if (prevOk && rhsOk) {
                        continue
                    }
                    return false
                }
                if (isPathPrefix(node.path, accessPath)) {
                    // Accessed path lies inside or equals the written field -> check RHS value at remaining suffix!
                    const suffix = accessPath.slice(node.path.length)
                    if (node.rhs.size === 0 || isProvenDisjointBase(node.rhs, suffix, false, seen)) {
                        continue
                    }
                    return false
                }
                if (isPathPrefix(accessPath, node.path)) {
                    // Accessed path is an ancestor of the written field -> check both prev and rhs!
                    const prevOk = node.prev.size === 0 || isProvenDisjointBase(node.prev, accessPath, false, seen)
                    const rhsOk = node.rhs.size === 0 || isProvenDisjointBase(node.rhs, [], true, seen)
                    if (prevOk && rhsOk) {
                        continue
                    }
                    return false
                }
                // Disjoint write path -> check prev at accessPath
                if (node.prev.size === 0 || isProvenDisjointBase(node.prev, accessPath, false, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'kill' || node.kind === 'dynamic_write' || node.kind === 'dynamic_kill') {
                if (node.prev.size > 0 && isProvenDisjointBase(node.prev, accessPath, isDynamic, seen)) {
                    if (node.kind === 'dynamic_write' && node.sourceVersions.size > 0) {
                        if (!isProvenDisjointBase(node.sourceVersions, [], true, seen)) {
                            return false
                        }
                    }
                    continue
                }
                return false
            }
            if (node.kind === 'call_return') {
                if (isProvenDisjointBase(node.body, accessPath, isDynamic, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'branch_join') {
                if (node.branches.length > 0 && node.branches.every(br => isProvenDisjointBase(br, accessPath, isDynamic, seen))) {
                    continue
                }
                return false
            }
            if (node.kind === 'persistent' && node.mode === 'init_once') {
                if (isProvenDisjointBase(node.init, accessPath, isDynamic, seen)) {
                    continue
                }
                return false
            }
            if (node.kind === 'param') {
                const incoming = graph.paramIncomingArgs.get(id)
                if (incoming != null && incoming.size > 0 && isProvenDisjointBase(incoming, accessPath, isDynamic, seen)) {
                    continue
                }
                return false
            }
            return false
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
        unresolvedCandidates: [],
        failedFiles,
        skippedFiles
    }
}
