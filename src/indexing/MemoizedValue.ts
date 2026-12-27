// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import { someFieldExprChild, someFieldStmtChild } from './FieldControlFlow'
import { FieldKeyFacts } from './FieldKeyFacts'
import type { BoundScopeFieldIR, FieldCallExpr, FieldExpr, FieldStmt } from './FieldIR'
import { collectLhsRootVar, collectWrittenVarsInStmts, isTrackableLocalVar } from './FieldPathExtractor'

type Scope = BoundScopeFieldIR
type Assignment = Extract<FieldStmt, { kind: 'assign' }>

/** Read a statically named request member. A singleton cell in a struct
 * constructor wraps one payload. It does not add a cell to that payload. */
export function requestMember (expr: FieldExpr | undefined, key: string): FieldExpr | undefined {
    if (expr?.kind !== 'struct_literal' || expr.operands.some(op => op.knownKey == null)) return
    const fields = expr.operands.filter(op => op.knownKey?.key === key)
    if (fields.length === 1) return fields[0].valueExpr
}

export interface MemoAccess {
    readonly request?: { namespace: string, key: string, payload: string }
    readonly read: string
    readonly write: string
    readonly selector: number | null
    readonly namespace: number
    readonly key: number
    readonly payload: number
    readonly store: string
    readonly keys: string
    readonly values: string
}

export function eachStatement (body: readonly FieldStmt[], visit: (s: FieldStmt, block: readonly FieldStmt[]) => void): void {
    for (const stmt of body) {
        visit(stmt, body)
        someFieldStmtChild(stmt, {
            onExpr: () => false,
            onBlock: nested => { eachStatement(nested, visit); return false },
            includeStructMergeFallback: false
        })
    }
}

/** A successful memoized return can only come from a previous publication.
 * Prove this for the indexed workspace. Keep the unrestricted lookup for
 * other uses, including the output before testing the hit flag. */
export class MemoizedValue {
    readonly directReads = new WeakMap<FieldCallExpr, string>()
    readonly publications = new WeakMap<FieldCallExpr, { channel: string, value: string }>()
    private readonly hits = new WeakMap<FieldCallExpr, FieldExpr>()

    constructor (private readonly calls: FieldCallAnalysis, private readonly facts: FieldKeyFacts) {}

    hit (call: FieldCallExpr): FieldExpr | undefined {
        return this.hits.get(call)
    }

    register (scope: Scope, access: MemoAccess): void {
        if (!this.pairedStorage(scope, access)) return
        this.registerClients(scope, scope, access)
    }

    registerClients (scope: Scope, writer: Scope, access: MemoAccess): void {
        if (
            this.facts.isScopeOpenToIndirectCalls(scope.scopeKey) ||
            this.facts.isScopeOpenToIndirectCalls(writer.scopeKey) ||
            scope.hasSelfWorkspaceMutation ||
            writer.hasSelfWorkspaceMutation
        ) {
            return
        }
        const actions = (caller: Scope, call: FieldCallExpr): readonly string[] | undefined => {
            const target = this.calls.getBound(caller, call.calleeName)
            if (access.selector == null) return target === writer ? [access.write] : target === scope ? [access.read] : []
            return target === scope ? this.facts.get(call.args[access.selector]) : []
        }
        const argument = (call: FieldCallExpr, field: 'namespace' | 'payload' | 'key'): FieldExpr | undefined =>
            access.request == null ? call.args[access[field]] : requestMember(call.args[0], access.request[field])
        const writes = new Map<string, Set<FieldCallExpr>>()
        const readers = new Set<Scope>()
        let open = false
        for (const caller of this.calls.boundScopes.values()) {
            const inspect = (expr: FieldExpr): boolean => {
                if (expr.kind === 'call') {
                    const lowerCallee = expr.calleeName.toLowerCase()
                    if (
                        (lowerCallee === 'eval' || lowerCallee === 'evalin') &&
                        !this.calls.isBuiltinShadowedInWorkspace(caller, lowerCallee)
                    ) {
                        open = true
                    } else if (
                        lowerCallee === 'evalc' &&
                        !this.calls.isBuiltinShadowedInWorkspace(caller, 'evalc') &&
                        !this.calls.isCleanCapturedEvalc(caller, expr)
                    ) {
                        open = true
                    } else if (
                        lowerCallee === 'run' &&
                        !this.calls.isBuiltinShadowedInWorkspace(caller, 'run') &&
                        !this.calls.isResolvedIndexedRunCall(caller, expr)
                    ) {
                        open = true
                    } else if (
                        (lowerCallee === 'feval' || lowerCallee === 'builtin' || lowerCallee === 'cellfun' || lowerCallee === 'arrayfun' || lowerCallee === 'structfun') &&
                        !this.calls.isBuiltinShadowedInWorkspace(caller, lowerCallee)
                    ) {
                        const first = expr.args[0]
                        if (lowerCallee !== 'feval' && lowerCallee !== 'builtin' && first?.kind === 'anonymous_func') {
                            // Body of inline anonymous callback is visited by someFieldExprChild below.
                        } else if (first?.kind === 'literal' && (first.stringValue != null || first.handleName != null)) {
                            const targetName = first.stringValue ?? first.handleName ?? ''
                            const lowerTarget = targetName.toLowerCase()
                            const resolvedTarget = this.calls.getBound(caller, targetName)
                            if (
                                resolvedTarget === scope ||
                                resolvedTarget === writer ||
                                resolvedTarget === 'ambiguous' ||
                                resolvedTarget === 'unavailable' ||
                                ['feval', 'builtin', 'eval', 'evalc', 'evalin', 'assignin', 'run', 'cellfun', 'arrayfun', 'structfun'].includes(lowerTarget)
                            ) {
                                open = true
                            }
                        } else {
                            open = true
                        }
                    }
                    if (expr.capturedCall != null) {
                        inspect(expr.capturedCall)
                    }
                    const action = actions(caller, expr)
                    if (action == null) open = true
                    else if (action.includes(access.write)) {
                        const namespace = this.facts.get(argument(expr, 'namespace'))
                        if (namespace == null) open = true
                        for (const name of namespace ?? []) {
                            const sites = writes.get(name) ?? new Set<FieldCallExpr>()
                            sites.add(expr)
                            writes.set(name, sites)
                        }
                    } else if (action.includes(access.read)) readers.add(caller)
                }
                return someFieldExprChild(expr, inspect)
            }
            eachStatement(caller.statements, stmt => {
                someFieldStmtChild(stmt, { onExpr: inspect, onBlock: () => false, includeStructMergeFallback: false })
            })
        }
        if (open) return
        for (const caller of readers) {
            if (caller.hasSelfWorkspaceMutation || caller.hasCallerWorkspaceMutation) continue
            const body = caller.statements
            for (const [i, stmt] of body.entries()) {
                if (stmt.kind !== 'multi_assign' || stmt.rhs.kind !== 'call' || this.calls.getBound(caller, stmt.rhs.calleeName) !== scope) continue
                const read = stmt.rhs
                const action = actions(caller, read)
                const names = this.facts.get(read.args[access.namespace])
                const key = read.args[access.key]
                const [flag, cached] = stmt.targets
                if (action?.length !== 1 || action[0] !== access.read || names?.length !== 1 ||
                    key?.kind !== 'var' || flag?.kind !== 'var' || cached?.kind !== 'var' ||
                    ![key.name, flag.name, cached.name].every(name => isTrackableLocalVar(caller, name))) continue
                const guard = body[i + 1]
                if (guard?.kind !== 'branch' || guard.branchKind !== 'if' || guard.branches.length !== 1 || guard.hasElseOrOtherwise) continue
                const { condExpr, body: arm } = guard.branches[0]
                const result = arm[0]
                if (condExpr?.kind !== 'var' || condExpr.name !== flag.name) continue
                const direct = result?.kind === 'return' && arm.length === 1 && access.request != null
                const copy = result?.kind === 'assign' && result.lhs.kind === 'var' && result.rhs.kind === 'var' &&
                    result.rhs.name === cached.name && arm[1]?.kind === 'return'
                    ? result
                    : undefined
                const output = direct ? cached.name : copy?.lhs.kind === 'var' ? copy.lhs.name : undefined
                if (output == null || !caller.outputParams.includes(output)) continue
                const sites = writes.get(names[0])
                if (sites?.size !== 1) continue
                const [put] = sites
                const publish = body.findIndex(s => s.kind === 'expr' && s.expr === put)
                const value = argument(put, 'payload')
                const writeKey = argument(put, 'key')
                if (publish <= i + 2 || value?.kind !== 'var' || value.name !== output ||
                    writeKey?.kind !== 'var' || writeKey.name !== key.name) continue
                const changed = new Set<string>()
                collectWrittenVarsInStmts(body.slice(i + 2, publish), changed)
                if (!changed.has(value.name) || changed.has(key.name)) continue
                if (access.request == null && copy != null) this.hits.set(read, copy.rhs)
                if (!direct || cached.name === flag.name || cached.name === key.name) continue
                // Only the hit arm returns this slot. A miss returns [] and
                // replaces it immediately. All keys share this one producer.
                const replacement = body[i + 2]
                if (replacement?.kind !== 'assign' || replacement.lhs.kind !== 'var' ||
                    replacement.lhs.name !== output || replacement.rhs.kind !== 'call' || publish !== i + 3 ||
                    replacement.rhs.args.some(a => a.kind !== 'var' || a.name === output)) continue
                const channel = scope.scopeKey + '::' + names[0]
                this.directReads.set(read, channel)
                this.publications.set(put, { channel, value: output })
            }
        }
    }

    /** Check initialization, replacement, append, reordering and removal.
     * No other assignment can introduce an entry into the payload cell. */
    private pairedStorage (scope: Scope, access: MemoAccess): boolean {
        const { store, keys, values } = access
        const entries = new Map<Assignment, readonly FieldStmt[]>()
        eachStatement(scope.statements, (s, block) => { if (s.kind === 'assign') entries.set(s, block) })
        const buckets = new Set<string>()
        const sources = new Set<string>()
        for (const { lhs, rhs } of entries.keys()) {
            if (lhs.kind !== 'var') continue
            if (rhs.kind === 'dynamic_field' && rhs.base.kind === 'var' && rhs.base.name === store) buckets.add(lhs.name)
            if (rhs.kind === 'indexed_access' && rhs.indexKind === 'brace' && rhs.base.kind === 'var' &&
                rhs.base.name === 'varargin' && rhs.indexExprs[0]?.kind === 'literal' &&
                rhs.indexExprs[0].numericValue === access.payload - scope.inputParams.indexOf('varargin') + 1) sources.add(lhs.name)
        }
        if (buckets.size !== 1 || sources.size !== 1) return false
        const [bucket] = buckets
        let initialized = false
        let appended = false
        for (const [{ lhs, rhs }, block] of entries) {
            const root = collectLhsRootVar(lhs)
            if (root === store) {
                if (lhs.kind === 'var' && (rhs.kind === 'rmfield' || (rhs.kind === 'struct_literal' && (rhs.operands.length === 0)))) continue
                if (lhs.kind !== 'dynamic_field' || lhs.hasTrailingDynamicOrIndex === true) return false
                if (lhs.trailingStatic.length > 0) {
                    if ([keys, values].includes(lhs.trailingStatic[0])) return false
                } else if (rhs.kind === 'call') {
                    if (!this.emptyBucket(scope, rhs, keys, values)) return false
                    initialized = true
                } else if (rhs.kind !== 'var' || rhs.name !== bucket) return false
            } else if (root === bucket) {
                if (lhs.kind === 'var') {
                    if (rhs.kind === 'dynamic_field' && rhs.base.kind === 'var' && rhs.base.name === store) continue
                    if (rhs.kind !== 'call' || rhs.args[0]?.kind !== 'var' || rhs.args[0].name !== bucket ||
                        !this.permutesTogether(scope, rhs, keys, values)) return false
                } else if (lhs.kind === 'indexed') {
                    const member = lhs.staticPrefix[0]
                    if (member !== keys && member !== values) continue
                    if (lhs.staticPrefix.length !== 1 || (lhs.trailingStatic.length > 0) || lhs.hasTrailingDynamic) return false
                    const index = lhs.indexExprs[0]
                    if (lhs.indexKind === 'paren') {
                        if (rhs.kind !== 'composite' || rhs.rawText !== '[]' || index?.kind !== 'literal' || index.numericValue !== 1) return false
                        const other = member === keys ? values : keys
                        if (!block.some(e => e.kind === 'assign' && e.lhs.kind === 'indexed' && e.lhs.rootName === bucket && e.lhs.staticPrefix[0] === other &&
                            e.lhs.indexKind === 'paren' && e.lhs.indexExprs[0]?.kind === 'literal' && e.lhs.indexExprs[0].numericValue === 1 &&
                            e.rhs.kind === 'composite' && e.rhs.rawText === '[]')) return false
                    } else if (member === values) {
                        if (rhs.kind !== 'var' || !sources.has(rhs.name)) return false
                        if (index?.kind === 'composite' && index.rawText.replace(/\s/g, '') === 'end+1') appended = true
                    }
                } else if (lhs.kind !== 'dotted' || [keys, values].includes(lhs.path[0])) return false
            }
        }
        return initialized && appended
    }

    emptyBucket (scope: Scope, call: FieldCallExpr, keys: string, values: string): boolean {
        const ctor = this.calls.getBound(scope, call.calleeName)
        if (typeof ctor !== 'object' || ctor.statements.length !== 1) return false
        const make = ctor.statements[0]
        if (make.kind !== 'assign' || make.lhs.kind !== 'var' || make.lhs.name !== ctor.outputParams[0] ||
            make.rhs.kind !== 'struct_literal') return false
        const fields = make.rhs.operands
        return [keys, values].every(member => {
            const op = fields.find(f => f.knownKey?.key === member)
            return op?.valueWrapper === 'singleton_cell' && op.valueExpr?.kind === 'cell_literal' && op.valueExpr.isEmpty
        })
    }

    permutesTogether (scope: Scope, call: FieldCallExpr, keys: string, values: string): boolean {
        const fn = this.calls.getBound(scope, call.calleeName)
        if (typeof fn !== 'object' || fn.inputParams[0] == null || fn.inputParams[0] !== fn.outputParams[0]) return false
        const root = fn.inputParams[0]
        let paired = false
        for (const stmt of fn.statements) {
            if (stmt.kind === 'assign' && collectLhsRootVar(stmt.lhs) !== root) continue
            if (stmt.kind !== 'branch' || stmt.branches.length !== 1) return false
            const indices = new Map<string, string>()
            for (const s of stmt.branches[0].body) {
                if (s.kind !== 'assign') return false
                if (collectLhsRootVar(s.lhs) !== root) {
                    if (s.lhs.kind === 'var' && [...indices.values()].includes(s.lhs.name)) return false
                    continue
                }
                if (s.lhs.kind !== 'dotted' || s.lhs.path.length !== 1) return false
                const member = s.lhs.path[0]
                if (member !== keys && member !== values) continue
                if (s.rhs.kind !== 'indexed_access' || s.rhs.indexKind !== 'paren' || s.rhs.base.kind !== 'dotted_access' ||
                    s.rhs.base.rootName !== root || s.rhs.base.path.join('.') !== member || s.rhs.indexExprs.length !== 1 ||
                    s.rhs.indexExprs[0].kind !== 'var' || indices.has(member)) return false
                indices.set(member, s.rhs.indexExprs[0].name)
            }
            if (!indices.has(keys) || indices.get(keys) !== indices.get(values)) return false
            paired = true
        }
        return paired
    }
}
