// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import { someFieldExprChild, someFieldStmtChild } from './FieldControlFlow'
import type { BoundScopeFieldIR, FieldExpr, FieldStmt } from './FieldIR'
import { collectWrittenVarsInStmts, isTrackableLocalVar } from './FieldPathExtractor'

type Read = Extract<FieldExpr, { kind: 'dynamic_field' }>
type List = Extract<FieldExpr, { kind: 'fieldnames' }>

interface Enumeration {
    readonly names: List
    readonly recursive: boolean
}

/** A loop over fieldnames reads keys belonging to a specific receiver.
 * Preserve this relation through a scalar key alias and a recursive visitor. */
export class FieldNameLoops {
    private readonly reads = new WeakMap<Read, Enumeration>()
    private readonly lists = new WeakSet<List>()

    private readonly visitors = new Set<BoundScopeFieldIR>()

    /** Match a local helper called with (value, fieldnames(value)). Bind
     * the two formals only if the site is the helper's only caller. */
    private forwardedLists (): Map<BoundScopeFieldIR, { expr: List, owner: string, list: string } | null> {
        const inputs = new Map<BoundScopeFieldIR, { expr: List, owner: string, list: string } | null>()
        for (const caller of this.calls.boundScopes.values()) {
            const visit = (expr: FieldExpr): boolean => {
                if (expr.kind === 'call') {
                    const fn = this.calls.getBound(caller, expr.calleeName)
                    if (typeof fn === 'object' && !fn.isPrimaryFunction && !fn.isClassMethod && fn.uri === caller.uri) {
                        const seen = inputs.has(fn)
                        inputs.set(fn, null)
                        const [value, names] = expr.args
                        const [owner, list] = fn.inputParams
                        if (!seen && expr.args.length === 2 && fn.inputParams.length === 2 && owner != null && list != null &&
                            value.kind === 'var' && names.kind === 'fieldnames' && names.base.kind === 'var' &&
                            value.name === names.base.name && !this.calls.isBuiltinShadowedInWorkspace(caller, 'fieldnames') &&
                            isTrackableLocalVar(fn, owner) && isTrackableLocalVar(fn, list)) {
                            inputs.set(fn, { expr: names, owner, list })
                        }
                    }
                }
                return someFieldExprChild(expr, visit)
            }
            const scan = (body: readonly FieldStmt[]): boolean => body.some(stmt => someFieldStmtChild(stmt,
                { onExpr: visit, onBlock: scan, includeStructMergeFallback: false }))
            scan(caller.statements)
        }
        return inputs
    }

    visitsFields (scope: BoundScopeFieldIR): boolean {
        return this.visitors.has(scope)
    }

    constructor (private readonly calls: FieldCallAnalysis) {
        const forwarded = this.forwardedLists()
        for (const scope of calls.boundScopes.values()) {
            if (!scope.hasSelfWorkspaceMutation && !scope.hasCallerWorkspaceMutation) this.scan(scope, scope.statements, forwarded.get(scope) ?? undefined)
        }
    }

    get (read: Read): Enumeration | undefined {
        return this.reads.get(read)
    }

    enumerated (list: List): boolean {
        return this.lists.has(list)
    }

    /** The fall-through path after rejecting unequal sorted name lists
     * can use either list to index either receiver. The orders can differ. */
    private equalNames (scope: BoundScopeFieldIR, stmt: FieldStmt): [string, string] | undefined {
        if (stmt.kind !== 'branch' || stmt.branchKind !== 'if' || stmt.branches.length !== 1 ||
            stmt.hasElseOrOtherwise || stmt.branches[0].body[0]?.kind !== 'return') return
        const test = stmt.branches[0].condExpr
        if (test?.kind !== 'unary_not' || test.operand.kind !== 'call' || test.operand.calleeName !== 'isequal' ||
            test.operand.args.length !== 2 || this.calls.isBuiltinShadowedInWorkspace(scope, 'isequal') ||
            this.calls.isBuiltinShadowedInWorkspace(scope, 'sort')) return
        const [a, b] = test.operand.args.map(arg => arg.kind === 'call' && arg.calleeName === 'sort' &&
            arg.args.length === 1 && arg.args[0].kind === 'var'
            ? arg.args[0].name
            : undefined)
        if (a != null && b != null && a !== b) return [a, b]
    }

    private scan (scope: BoundScopeFieldIR, stmts: readonly FieldStmt[], input?: { expr: List, owner: string, list: string }): void {
        const lists = new Map<string, { expr: List, owner: string }>()
        if (input != null) lists.set(input.list, input)
        const peers = new Map<string, string>()
        for (const stmt of stmts) {
            someFieldStmtChild(stmt, {
                onExpr: () => false,
                onBlock: body => { this.scan(scope, body); return false },
                includeStructMergeFallback: false
            })
            if (lists.size > 0) {
                const written = new Set<string>()
                collectWrittenVarsInStmts([stmt], written)
                for (const [name, source] of lists) {
                    if (written.has(name) || written.has(source.owner)) {
                        lists.delete(name)
                        peers.delete(name)
                    }
                }
                for (const [name, peer] of peers) if (!lists.has(peer)) peers.delete(name)
                if (stmt.kind === 'bare_load' || stmt.kind === 'clear') {
                    lists.clear()
                    peers.clear()
                }
                const pair = this.equalNames(scope, stmt)
                if (pair?.every(name => lists.has(name)) === true) {
                    peers.set(pair[0], pair[1])
                    peers.set(pair[1], pair[0])
                }
                if (stmt.kind === 'loop' && stmt.loopVar != null && stmt.loopKind === 'for' &&
                    stmt.iterOrCondExpr != null && 'rawText' in stmt.iterOrCondExpr &&
                    !this.calls.isBuiltinShadowedInWorkspace(scope, 'numel')) {
                    const list = /^\s*1\s*:\s*numel\s*\(\s*([A-Za-z]\w*)\s*\)\s*$/.exec(stmt.iterOrCondExpr.rawText)?.[1]
                    const source = list == null ? undefined : lists.get(list)
                    if (list != null && source != null) {
                        const changes = new Set<string>()
                        collectWrittenVarsInStmts(stmt.body, changes)
                        if (isTrackableLocalVar(scope, stmt.loopVar) && !changes.has(stmt.loopVar)) {
                            this.bind(scope, source.expr, source.owner, list, stmt.loopVar, stmt.body)
                            const peer = lists.get(peers.get(list) ?? '')
                            if (peer != null) this.bind(scope, peer.expr, peer.owner, list, stmt.loopVar, stmt.body)
                        }
                    }
                }
            }
            if (stmt.kind === 'assign' && stmt.lhs.kind === 'var' && stmt.rhs.kind === 'fieldnames' && stmt.rhs.base.kind === 'var' &&
                isTrackableLocalVar(scope, stmt.lhs.name) && isTrackableLocalVar(scope, stmt.rhs.base.name)) {
                lists.set(stmt.lhs.name, { expr: stmt.rhs, owner: stmt.rhs.base.name })
            }
        }
    }

    private bind (scope: BoundScopeFieldIR, names: List, owner: string, list: string, counter: string, body: readonly FieldStmt[]): void {
        const aliases = new Set<string>()
        const indexedKey = (e: FieldExpr): boolean =>
            e.kind === 'indexed_access' && e.indexKind === 'brace' && e.base.kind === 'var' && e.base.name === list &&
            e.trailingSegments.length === 0 && e.indexExprs.length === 1 && e.indexExprs[0].kind === 'var' && e.indexExprs[0].name === counter
        const visit = (expr: FieldExpr, recursive = false): boolean => {
            if (expr.kind === 'dynamic_field' && expr.base.kind === 'var' && expr.base.name === owner &&
                (indexedKey(expr.keyExpr) || (expr.keyExpr.kind === 'var' && aliases.has(expr.keyExpr.name)))) {
                if (recursive) this.visitors.add(scope)
                this.reads.set(expr, { names, recursive })
                this.lists.add(names)
            }
            if (expr.kind === 'call') {
                const callee = this.calls.getBound(scope, expr.calleeName)
                expr.args.forEach((arg, index) => {
                    const descends = arg.kind === 'dynamic_field' && typeof callee === 'object' &&
                        this.returnsTo(scope, owner, callee, index)
                    visit(arg, descends)
                })
            } else someFieldExprChild(expr, child => visit(child))
            return false
        }
        for (const stmt of body) {
            someFieldStmtChild(stmt, { onExpr: visit, onBlock: () => false, includeStructMergeFallback: false })
            const written = new Set<string>()
            collectWrittenVarsInStmts([stmt], written)
            for (const key of written) aliases.delete(key)
            if (stmt.kind === 'assign' && stmt.lhs.kind === 'var' && isTrackableLocalVar(scope, stmt.lhs.name) && indexedKey(stmt.rhs)) aliases.add(stmt.lhs.name)
        }
    }

    /** Accept direct recursion and a dispatcher that passes the same
     * unchanged argument to the visitor inside an isstruct branch. */
    private returnsTo (scope: BoundScopeFieldIR, owner: string, callee: BoundScopeFieldIR, index: number): boolean {
        const position = scope.inputParams.indexOf(owner)
        if (position < 0) return false
        if (callee === scope) return position === index
        const name = callee.inputParams[index]
        if (name == null || callee.hasSelfWorkspaceMutation || callee.hasCallerWorkspaceMutation || this.calls.isBuiltinShadowedInWorkspace(callee, 'isstruct')) return false
        const writes = new Set<string>()
        collectWrittenVarsInStmts(callee.statements, writes)
        if (writes.has(name)) return false
        return callee.statements.some(stmt => stmt.kind === 'branch' && stmt.branches.some(arm => {
            const test = arm.condExpr
            if (test?.kind !== 'call' || test.calleeName !== 'isstruct' || test.args[0]?.kind !== 'var' || test.args[0].name !== name) return false
            return arm.body.some(s => {
                const expr = s.kind === 'assign' ? s.rhs : s.kind === 'expr' ? s.expr : undefined
                if (expr?.kind !== 'call' || this.calls.getBound(callee, expr.calleeName) !== scope) return false
                const arg = expr.args[position]
                return arg?.kind === 'var' && arg.name === name
            })
        }))
    }
}
