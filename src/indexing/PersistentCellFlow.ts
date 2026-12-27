// Copyright 2026 The MathWorks, Inc.

import type { BoundScopeFieldIR, FieldExpr, FieldStmt } from './FieldIR'
import { collectWrittenVarsInStmts } from './FieldPathExtractor'
import { FieldKeyFacts } from './FieldKeyFacts'
import { CacheTuple, overlaps } from './CacheTuple'
import { FieldCallAnalysis } from './FieldCallAnalysis'
import { eachStatement, MemoizedValue } from './MemoizedValue'

function compact (expr?: FieldExpr): string {
    if (expr?.kind === 'var') return expr.name
    if (expr?.kind === 'literal') return expr.numericText ?? String(expr.logicalValue)
    return expr != null && 'rawText' in expr ? expr.rawText.replace(/\.\.\.[^\n]*\n|\s/g, '') : ''
}

function assigned (stmt: FieldStmt, name: string | null, value: string): boolean {
    return stmt?.kind === 'assign' && stmt.lhs.kind === 'var' && stmt.lhs.name === name && compact(stmt.rhs) === value
}

function rejection (stmt: FieldStmt, output: string | null, condition: string): boolean {
    if (stmt?.kind !== 'branch' || stmt.branches.length !== 1 || stmt.branchKind !== 'if') return false
    const arm = stmt.branches[0]
    return compact(arm.condExpr) === condition && assigned(arm.body[0], output, 'false') && arm.body[1]?.kind === 'return'
}

/** Verify both recursive branches and the leaf comparison of a tuple component.
 * Class, dimensions, complexity and sparse storage must agree before descent. */
function recursiveEquality (calls: FieldCallAnalysis, scope: BoundScopeFieldIR, test: FieldStmt, a: string, b: string): boolean {
    if (test.kind !== 'branch') return false
    const guard = test.branches[0]?.condExpr
    if (guard?.kind !== 'unary_not' || guard.operand.kind !== 'call') return false
    const name = guard.operand.calleeName
    const compare = calls.getBound(scope, name)
    if (typeof compare !== 'object' || calls.getBound(compare, name) !== compare || compare.hasSelfWorkspaceMutation || compare.hasCallerWorkspaceMutation ||
        !rejection(test, scope.outputParams[0], `~${name}(${a},${b})`) || compare.statements.length !== 2 ||
        ['class', 'size', 'strcmp', 'isequal', 'isreal', 'issparse', 'iscell', 'isstruct', 'fieldnames', 'numel', 'isequaln', 'false', 'true']
            .some(fn => calls.isBuiltinShadowedInWorkspace(compare, fn))) return false
    const [x, y] = compare.inputParams
    const [ok] = compare.outputParams
    const [types, split] = compare.statements
    if (x == null || y == null || ok == null || !rejection(types, ok,
        `~strcmp(class(${x}),class(${y}))||~isequal(size(${x}),size(${y}))||isreal(${x})~=isreal(${y})||issparse(${x})~=issparse(${y})`) ||
        split.kind !== 'branch' || split.branchKind !== 'if' || !split.hasElseOrOtherwise || split.branches.length !== 3) return false
    const [cells, structs, other] = split.branches
    if (compact(cells.condExpr) !== `iscell(${x})` || cells.body.length !== 2 || !assigned(cells.body[1], ok, 'true') ||
        compact(structs.condExpr) !== `isstruct(${x})` || structs.body.length !== 5 || !assigned(structs.body[4], ok, 'true') ||
        other.body.length !== 1 || !assigned(other.body[0], ok, `isequaln(${x},${y})`)) return false
    const [lhs, rhs, check, elements] = structs.body
    const items = cells.body[0]
    if (lhs.kind !== 'assign' || lhs.lhs.kind !== 'var' || compact(lhs.rhs) !== `fieldnames(${x})` ||
        rhs.kind !== 'assign' || rhs.lhs.kind !== 'var' || compact(rhs.rhs) !== `fieldnames(${y})` ||
        !rejection(check, ok, `~isequal(${lhs.lhs.name},${rhs.lhs.name})`)) return false
    const all = (s: FieldStmt, input: string): s is Extract<FieldStmt, { kind: 'loop' }> & { loopVar: string } =>
        s.kind === 'loop' && s.loopKind === 'for' && s.loopVar != null && compact(s.iterOrCondExpr) === `1:numel(${input})`
    if (!all(items, x) || items.body.length !== 1 ||
        !rejection(items.body[0], ok, `~${name}(${x}{${items.loopVar}},${y}{${items.loopVar}})`) ||
        !all(elements, x) || elements.body.length !== 1) return false
    const keys = elements.body[0]
    if (!all(keys, lhs.lhs.name) || keys.body.length !== 2) return false
    const [key, reject] = keys.body
    if (key.kind !== 'assign' || key.lhs.kind !== 'var' || compact(key.rhs) !== `${lhs.lhs.name}{${keys.loopVar}}`) return false
    const suffix = `(${elements.loopVar}).(${key.lhs.name})`
    return rejection(reject, ok, `~${name}(${x}${suffix},${y}${suffix})`)
}

/** Only partition when the resolved lookup tests every tuple component.
 * Other comparators still get namespace-level may-flow. */
export function exactSearch (calls: FieldCallAnalysis, scope: BoundScopeFieldIR, name: string): boolean {
    const search = calls.getBound(scope, name)
    if (typeof search !== 'object' || search.statements.length !== 2 || calls.isBuiltinShadowedInWorkspace(search, 'numel')) return false
    const [keys, key] = search.inputParams
    const [index] = search.outputParams
    const [init, scan] = search.statements
    if (keys == null || key == null || !assigned(init, index, '0') || scan.kind !== 'loop' || scan.loopVar == null || scan.body.length !== 1 ||
        compact(scan.iterOrCondExpr) !== 'numel(' + keys + '):-1:1') return false
    const test = scan.body[0]
    if (test.kind !== 'branch' || test.branchKind !== 'if' || test.branches.length !== 1) return false
    const { condExpr, body } = test.branches[0]
    if (condExpr?.kind !== 'call' || compact(condExpr.args[0]) !== keys + '{' + scan.loopVar + '}' ||
        compact(condExpr.args[1]) !== key || !assigned(body[0], index, scan.loopVar) || body[1]?.kind !== 'return') return false
    const compare = calls.getBound(search, condExpr.calleeName)
    if (typeof compare !== 'object' || compare.statements.length !== 4 ||
        ['numel', 'strcmp', 'class', 'isequal', 'size', 'isreal', 'isequaln', 'false', 'true']
            .some(fn => calls.isBuiltinShadowedInWorkspace(compare, fn))) return false
    const [a, b] = compare.inputParams
    const [ok] = compare.outputParams
    const [length, countCheck, loop, success] = compare.statements
    if (a == null || b == null || length.kind !== 'assign' || length.lhs.kind !== 'var' || compact(length.rhs) !== 'numel(' + a + ')' ||
        !rejection(countCheck, ok, length.lhs.name + '~=numel(' + b + ')') || !assigned(success, ok, 'true') ||
        loop.kind !== 'loop' || loop.loopVar == null || compact(loop.iterOrCondExpr) !== '1:' + length.lhs.name) return false
    if (loop.body.length === 1) {
        return recursiveEquality(calls, compare, loop.body[0], `${a}{${loop.loopVar}}`, `${b}{${loop.loopVar}}`)
    }
    if (loop.body.length !== 3) return false
    const [left, right, guard] = loop.body
    if (left.kind !== 'assign' || left.lhs.kind !== 'var' || right.kind !== 'assign' || right.lhs.kind !== 'var' ||
        compact(left.rhs) !== a + '{' + loop.loopVar + '}' || compact(right.rhs) !== b + '{' + loop.loopVar + '}') return false
    const x = left.lhs.name
    const y = right.lhs.name
    return rejection(guard, ok, `~strcmp(class(${x}),class(${y}))||~isequal(size(${x}),size(${y}))||` +
        `isreal(${x})~=isreal(${y})||~isequaln(${x},${y})`)
}

/** A brace read of an append-only cell can only return one of its
 * published elements. Empty resets and eviction do not add new sources.
 * Keep all publications when the lookup does not prove a unique key. */
export function persistentCellChannels (scope: BoundScopeFieldIR): Map<string, string> {
    const channels = new Map<string, string>()
    if (scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation || scope.persistentVars.size === 0) return channels
    for (const name of scope.persistentVars) {
        if (scope.nestedMutatedVars.has(name)) continue
        let initialized = false
        let appended = false
        let open = false
        eachStatement(scope.statements, stmt => {
            if (open || stmt.kind === 'branch') return
            const written = new Set<string>()
            collectWrittenVarsInStmts([stmt], written)
            if (stmt.kind === 'bare_load' || stmt.kind === 'clear') open = true
            if (!written.has(name)) return
            if (stmt.kind === 'assign') {
                const { lhs, rhs } = stmt
                if (lhs.kind === 'var' && rhs.kind === 'cell_literal' && rhs.isEmpty) {
                    initialized = true
                    return
                }
                if (lhs.kind === 'indexed' && lhs.staticPrefix.length === 0 && lhs.trailingStatic.length === 0 &&
                    !lhs.hasTrailingDynamic && lhs.indexExprs.length === 1) {
                    if (lhs.indexKind === 'paren' && compact(rhs) === '[]') return
                    if (lhs.indexKind === 'brace' && compact(lhs.indexExprs[0]) === 'end+1') {
                        appended = true
                        return
                    }
                }
            }
            open = true
        })
        if (initialized && appended && !open) channels.set(name, scope.scopeKey + '::cell::' + name)
    }
    return channels
}

interface Retained {
    readonly key: CacheTuple
    readonly sources: Set<string>
    receiver?: string
}

/** Register both directions. A read may appear before its publisher. */
export class CellPayloads {
    private readonly buckets = new Map<string, Map<string, Retained>>()

    constructor (
        private readonly parameter: (label: string) => string,
        private readonly link: (param: string, values: ReadonlySet<string>) => void
    ) {}

    bind (channel: string, key: CacheTuple): string
    bind (channel: string, key: CacheTuple, values: ReadonlySet<string>): void
    bind (channel: string, key: CacheTuple, values?: ReadonlySet<string>): string | undefined {
        const entries = this.buckets.get(channel) ?? new Map<string, Retained>()
        this.buckets.set(channel, entries)
        const token = JSON.stringify(key ?? null)
        const entry: Retained = entries.get(token) ?? { key, sources: new Set<string>() }
        entries.set(token, entry)
        if (values != null) {
            for (const id of values) entry.sources.add(id)
            for (const other of entries.values()) {
                if (other.receiver != null && overlaps(key, other.key)) this.link(other.receiver, values)
            }
        } else if (entry.receiver == null) {
            entry.receiver = this.parameter(channel + '::' + token)
            for (const other of entries.values()) {
                if (other.sources.size > 0 && overlaps(key, other.key)) this.link(entry.receiver, other.sources)
            }
        }
        return entry.receiver
    }
}

interface Lookup {
    readonly bucket: Bucket
    readonly member: string
    readonly slot: number
}

interface Bucket {
    readonly name: string
    readonly key: string
    readonly namespace: number
}

export interface Transfer {
    readonly keyMember?: string
    readonly keySlot?: number
    readonly action: string
    readonly namespace: number
    readonly member: string
    readonly direction: 'input' | 'output'
    readonly index: number
}

/** May-flow across invocations of a switch-based persistent dictionary.
 * Cell positions can change on promotion and eviction. Join values only
 * within a namespace and member. Keep the original lookup for a miss,
 * unindexed callers and values retained from before the current analysis. */
export class PersistentCellFlow {
    private readonly transfers: Transfer[] = []
    private readonly ambiguousReturns = new Set<string>()
    private readonly selector: number
    private readonly rest: number

    constructor (private readonly scope: BoundScopeFieldIR, private readonly calls: FieldCallAnalysis, memo: MemoizedValue) {
        const dispatch = scope.statements.find(s => s.kind === 'branch' && s.switchExpr != null)
        this.selector = dispatch?.kind === 'branch' && dispatch.switchExpr?.kind === 'var'
            ? scope.inputParams.indexOf(dispatch.switchExpr.name)
            : -1
        this.rest = scope.inputParams.indexOf('varargin')
        if (this.selector < 0 || this.rest < 0 || !scope.hasVarargout || dispatch?.kind !== 'branch' || dispatch.switchExpr?.kind !== 'var') return
        const written = new Set<string>()
        collectWrittenVarsInStmts(scope.statements, written)
        if (scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation || written.has('varargin') || written.has(dispatch.switchExpr.name)) return
        for (const arm of dispatch.branches) {
            if (arm.condExpr?.kind === 'literal' && arm.condExpr.stringValue != null) {
                this.analyzeArm(arm.condExpr.stringValue, arm.body)
            }
        }
        for (const output of this.transfers) {
            if (output.direction !== 'output' || output.index !== 1 || output.keyMember == null || output.keySlot == null) continue
            if (this.ambiguousReturns.has(output.action) ||
                this.transfers.filter(t => t.direction === 'output' && t.action === output.action && t.index === 1).length !== 1) continue
            const inputs = this.transfers.filter(t => t.direction === 'input' && t.member === output.member)
            const [input] = inputs
            if (inputs.length !== 1 || input.keySlot !== output.keySlot || input.namespace !== output.namespace) continue
            const [store, values, extra] = output.member.split('.')
            if (extra != null) continue
            memo.register(scope, {
                read: output.action,
                write: input.action,
                selector: this.selector,
                store,
                keys: output.keyMember,
                values,
                // The internal argument vector inserts the varargin cell before its individual slots.
                namespace: this.rest + output.namespace - 1,
                key: this.rest + output.keySlot - 1,
                payload: input.index - 1
            })
        }
    }

    bind (args: readonly FieldExpr[], keys: FieldKeyFacts, link: (channel: string, transfer: Transfer, key: CacheTuple) => void): void {
        if (!keys.canBindSlots(this.scope)) return
        const actions = keys.get(args[this.selector])
        if (actions?.length !== 1) return
        for (const transfer of this.transfers) {
            if (transfer.action !== actions[0]) continue
            const names = keys.get(args[this.rest + transfer.namespace - 1])
            const key = transfer.keySlot == null ? undefined : keys.tuples.get(args[this.rest + transfer.keySlot - 1])
            if (names?.length === 1) link(this.scope.scopeKey + '::' + transfer.member + '::' + names[0], transfer, key)
        }
    }

    private analyzeArm (action: string, body: readonly FieldStmt[]): void {
        const writes = new Map<Bucket, Map<string, Transfer>>()
        const visit = (
            statements: readonly FieldStmt[],
            slots: Map<string, number>,
            buckets: Map<string, Bucket>,
            outputs: Map<string, Pick<Transfer, 'member' | 'namespace' | 'keySlot' | 'keyMember'>>,
            searches: Map<string, Lookup>
        ): void => {
            const appended = new Map<Bucket, number>()
            for (const stmt of statements) {
                if (stmt.kind === 'branch') {
                    // A write to an existing bucket can reach the outer store.
                    // A local alias in one arm cannot supply the other arm.
                    for (const arm of stmt.branches) visit(arm.body, new Map(slots), new Map(buckets), new Map(outputs), new Map(searches))
                    const changed = new Set<string>()
                    collectWrittenVarsInStmts([stmt], changed)
                    for (const name of changed) {
                        slots.delete(name)
                        searches.delete(name)
                        outputs.delete(name)
                    }
                    continue
                }
                if (stmt.kind !== 'assign') continue
                const { lhs, rhs } = stmt
                if (lhs.kind === 'var' && lhs.name === 'varargout') {
                    const [flag, payload] = rhs.kind === 'cell_literal' ? rhs.elements : []
                    if (compact(flag) !== 'false' && (compact(flag) !== 'true' || payload?.kind !== 'var' ||
                        !outputs.has(payload.name))) this.ambiguousReturns.add(action)
                }
                if (lhs.kind === 'var') {
                    searches.delete(lhs.name)
                    slots.delete(lhs.name)
                    buckets.delete(lhs.name)
                    outputs.delete(lhs.name)
                    const arg = rhs.kind === 'call' && rhs.calleeName === 'char' ? rhs.args[0] : rhs
                    if (arg?.kind === 'indexed_access' && arg.indexKind === 'brace' &&
                        arg.base.kind === 'var' && arg.base.name === 'varargin' && arg.trailingSegments.length === 0 &&
                        arg.indexExprs.length === 1 && arg.indexExprs[0].kind === 'literal' && arg.indexExprs[0].numericValue != null) {
                        slots.set(lhs.name, arg.indexExprs[0].numericValue)
                    } else if (rhs.kind === 'dynamic_field' && rhs.base.kind === 'var' &&
                        this.scope.persistentVars.has(rhs.base.name) && rhs.keyExpr.kind === 'var') {
                        const namespace = slots.get(rhs.keyExpr.name)
                        if (namespace != null) buckets.set(lhs.name, { name: rhs.base.name, key: rhs.keyExpr.name, namespace })
                    } else if (rhs.kind === 'call' && rhs.args[0]?.kind === 'dotted_access' && rhs.args[1]?.kind === 'var') {
                        const bucket = buckets.get(rhs.args[0].rootName)
                        const slot = slots.get(rhs.args[1].name)
                        if (bucket != null && slot != null && exactSearch(this.calls, this.scope, rhs.calleeName)) {
                            searches.set(lhs.name, { bucket, member: rhs.args[0].path.join('.'), slot })
                        }
                    } else if (rhs.kind === 'indexed_access' && rhs.indexKind === 'brace' &&
                        rhs.base.kind === 'dotted_access' && rhs.trailingSegments.length === 0) {
                        const bucket = buckets.get(rhs.base.rootName)
                        if (bucket != null) {
                            const hit = rhs.indexExprs.length === 1 ? searches.get(compact(rhs.indexExprs[0])) : undefined
                            outputs.set(lhs.name, {
                                keySlot: hit?.bucket === bucket ? hit.slot : undefined,
                                keyMember: hit?.bucket === bucket ? hit.member : undefined,
                                member: [bucket.name, ...rhs.base.path].join('.'),
                                namespace: bucket.namespace
                            })
                        }
                    } else if (lhs.name === 'varargout' && rhs.kind === 'cell_literal' && rhs.dimensions?.rows === 1) {
                        for (const [index, value] of rhs.elements.entries()) {
                            const source = value.kind === 'var' ? outputs.get(value.name) : undefined
                            if (source != null) this.transfers.push({ action, ...source, direction: 'output', index })
                        }
                    }
                } else if (lhs.kind === 'indexed' && lhs.indexKind === 'brace' && rhs.kind === 'var') {
                    const bucket = buckets.get(lhs.rootName)
                    const slot = slots.get(rhs.name)
                    if (bucket == null || slot == null || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamic) continue
                    const member = [bucket.name, ...lhs.staticPrefix].join('.')
                    const values = writes.get(bucket) ?? new Map<string, Transfer>()
                    const index = lhs.indexExprs.length === 1 ? compact(lhs.indexExprs[0]) : ''
                    const hit = searches.get(index)
                    const keySlot = index === 'end+1' ? appended.get(bucket) : hit?.bucket === bucket ? hit.slot : undefined
                    if (index === 'end+1' && [...searches.values()].some(s => s.bucket === bucket &&
                        s.member === lhs.staticPrefix.join('.') && s.slot === slot)) appended.set(bucket, slot)
                    values.set(member + ':' + rhs.name + ':' + String(keySlot), {
                        action, member, namespace: bucket.namespace, direction: 'input', index: this.rest + slot, keySlot
                    })
                    writes.set(bucket, values)
                } else if (lhs.kind === 'dynamic_field' && lhs.keyExpr.kind === 'var' && rhs.kind === 'var') {
                    const bucket = buckets.get(rhs.name)
                    if (bucket?.name !== lhs.rootName || bucket.key !== lhs.keyExpr.name || slots.get(bucket.key) !== bucket.namespace ||
                        lhs.staticPrefix.length > 0 || lhs.trailingStatic.length > 0 || lhs.hasTrailingDynamicOrIndex === true) continue
                    for (const transfer of writes.get(bucket)?.values() ?? []) this.transfers.push(transfer)
                }
            }
        }
        visit(body, new Map(), new Map(), new Map(), new Map())
    }
}
