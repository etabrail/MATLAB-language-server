// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import { someFieldExprChild } from './FieldControlFlow'
import type { BoundScopeFieldIR, FieldExpr, FieldStmt } from './FieldIR'
import {
    collectLhsRootVar,
    collectWrittenVarsInStmts,
    isProvenNonCellValueExpr,
    isTrackableLocalVar
} from './FieldPathExtractor'
import { mayExpandAsCslArg } from './FieldSelectorDomains'

interface Summary {
    readonly outputs: readonly boolean[]
    readonly required: ReadonlyArray<{ index: number, suffix: string }>
}

function path (expr: FieldExpr): string | undefined {
    if (expr.kind === 'var') return expr.name
    if (expr.kind === 'dotted_access') return [expr.rootName, ...expr.path].join('.')
    return undefined
}

function intersect (sets: Array<Set<string>>): Set<string> {
    return new Set([...(sets[0] ?? [])].filter(key => sets.every(s => s.has(key))))
}

/** Numeric arrays do not expand struct constructors. Track this separately
 * from field origins so a successful conversion never hides a field read. */
export class FieldNumericFacts {
    private readonly known = new WeakSet<FieldExpr>()
    private readonly summaries = new Map<string, Summary>()

    constructor (private readonly calls: FieldCallAnalysis) {}

    proves (scope: BoundScopeFieldIR, value: FieldExpr): boolean {
        this.analyze(scope)
        return this.known.has(value)
    }

    /** Only the first disjunct must be false to reach the normal exit of
     * a throwing guard. Accept only built-in numeric class predicates. */
    guardedInput (sc: BoundScopeFieldIR, guard?: FieldExpr): string | undefined {
        const first = guard?.kind === 'short_circuit' && guard.operator === '||' ? guard.operands[0] : guard
        if (first?.kind !== 'unary_not' || first.operand.kind !== 'call') return
        const { args, calleeName } = first.operand
        if (args[0]?.kind !== 'var' || !isTrackableLocalVar(sc, args[0].name) ||
            this.calls.getBound(sc, calleeName) !== 'external' || this.calls.isBuiltinShadowedInWorkspace(sc, calleeName)) return
        if (calleeName === 'isnumeric' && args.length === 1) return args[0].name
        if (calleeName === 'isa' && args.length === 2 && args[1].kind === 'literal' &&
            /^(?:double|single|u?int(?:8|16|32|64))$/.test(args[1].stringValue ?? '')) return args[0].name
    }

    /** Trace a request member through a local check record and a predicate.
     * A successful return narrows only the variable supplied for that member. */
    validatedMember (scope: BoundScopeFieldIR, call: FieldExpr): { readonly expr: Extract<FieldExpr, { kind: 'var' }>, readonly isNonCell: boolean } | undefined {
        if (call.kind !== 'call' || call.args[0]?.kind !== 'struct_literal') return
        const fn = this.calls.getBound(scope, call.calleeName)
        if (typeof fn !== 'object' || fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation || fn.inputParams[0] == null) return
        const input = fn.inputParams[0]
        const guard = fn.statements[fn.statements.length - 1]
        const forward = fn.statements[fn.statements.length - 2]
        if (guard?.kind !== 'branch' || guard.branchKind !== 'if' || guard.branches.length !== 1 ||
            forward?.kind !== 'assign' || forward.lhs.kind !== 'var' || forward.rhs.kind !== 'struct_literal' ||
            forward.lhs.name === input || !isTrackableLocalVar(fn, forward.lhs.name)) return
        const { condExpr, body } = guard.branches[0]
        if (condExpr?.kind !== 'unary_not' || condExpr.operand.kind !== 'call' ||
            condExpr.operand.args[0]?.kind !== 'var' || condExpr.operand.args[0].name !== forward.lhs.name ||
            body[0]?.kind !== 'expr' || !this.calls.isDirectAlwaysThrowExpr(fn, body[0].expr)) return
        const predicate = this.calls.getBound(fn, condExpr.operand.calleeName)
        if (typeof predicate !== 'object' || predicate.statements.length !== 1 ||
            this.calls.isBuiltinShadowedInWorkspace(predicate, 'isnumeric')) return
        const result = predicate.statements[0]
        if (result.kind !== 'assign' || result.lhs.kind !== 'var' || result.lhs.name !== predicate.outputParams[0]) return
        let test = result.rhs
        while (test.kind === 'short_circuit' && test.operator === '&&') test = test.operands[0]
        const testArg = test.kind === 'call' && test.calleeName === 'isnumeric' ? test.args[0] : undefined
        if (testArg?.kind !== 'dotted_access' || testArg.rootName !== predicate.inputParams[0] || testArg.path.length !== 1) return
        const sourceOp = forward.rhs.operands.some(op => op.knownKey == null)
            ? undefined
            : forward.rhs.operands.filter(op => op.knownKey?.key === testArg.path[0])
        const source = sourceOp?.length === 1 ? sourceOp[0].valueExpr : undefined
        if (source?.kind !== 'dotted_access' || source.rootName !== input || source.path.length !== 1) return
        const field = source.path[0]
        // Optional defaults may set other members. No path can skip the guard.
        const safe = (s: FieldStmt): boolean => s.kind === 'assign'
            ? collectLhsRootVar(s.lhs) !== input || (s.lhs.kind === 'dotted' && s.lhs.path[0] !== field)
            : s.kind === 'branch' && s.branches.every(arm => arm.body.every(safe))
        if (!fn.statements.slice(0, -2).every(safe) || !isTrackableLocalVar(fn, input)) return
        const argOps = call.args[0].operands.some(op => op.knownKey == null)
            ? undefined
            : call.args[0].operands.filter(op => op.knownKey?.key === field)
        const arg = argOps?.length === 1 ? argOps[0].valueExpr : undefined
        if (arg?.kind === 'var' && isTrackableLocalVar(scope, arg.name)) {
            const isNonCell = sourceOp?.[0].valueWrapper === 'singleton_cell' && argOps?.[0].valueWrapper === 'singleton_cell'
            return { expr: arg, isNonCell }
        }
    }

    /** Follow only unconditional forwarding of the original input. */
    validatesNumeric (scope: BoundScopeFieldIR, call: FieldExpr, seen = new Set<string>()): boolean {
        if (call.kind !== 'call' || call.args[0]?.kind !== 'var') return false
        const callee = this.calls.getBound(scope, call.calleeName)
        if (typeof callee !== 'object' || callee.inputParams[0] == null || seen.has(callee.scopeKey) ||
            callee.hasSelfWorkspaceMutation || callee.hasCallerWorkspaceMutation) return false
        seen.add(callee.scopeKey)
        // Optional defaults and reads from a separate bounds argument
        // leave the value that reaches the numeric guard unchanged.
        const first = callee.statements.find(s => {
            if (s.kind === 'assign' && s.lhs.kind === 'var' && !callee.inputParams.includes(s.lhs.name) &&
                isTrackableLocalVar(callee, s.lhs.name) && s.rhs.kind === 'indexed_access' && s.rhs.indexKind === 'paren' &&
                s.rhs.base.kind === 'var' && callee.inputParams.indexOf(s.rhs.base.name) > 0 &&
                s.rhs.trailingSegments.length === 0 && s.rhs.indexExprs.length === 1 &&
                s.rhs.indexExprs[0].kind === 'literal' && s.rhs.indexExprs[0].numericValue != null) return false
            if (s.kind !== 'branch' || s.branches.length !== 1 || s.hasElseOrOtherwise) return true
            const test = s.branches[0].condExpr
            return test?.kind !== 'composite' || !/^\s*nargin\s*<\s*\d+\s*$/.test(test.rawText) ||
                !s.branches[0].body.every(b => b.kind === 'assign' && b.lhs.kind === 'var' &&
                    b.lhs.name !== callee.inputParams[0] && callee.inputParams.includes(b.lhs.name))
        })
        if (first?.kind === 'expr' && first.expr.kind === 'call' && first.expr.args[0]?.kind === 'var' &&
            first.expr.args[0].name === callee.inputParams[0]) return this.validatesNumeric(callee, first.expr, seen)
        if (first?.kind !== 'branch' || first.branchKind !== 'if' || this.calls.isBuiltinShadowedInWorkspace(callee, 'isnumeric')) return false
        const guard = first.branches[0]?.condExpr
        const check = guard?.kind === 'short_circuit' && guard.operator === '||' ? guard.operands[0] : guard
        const fails = (body: readonly FieldStmt[]): boolean => {
            const failure = body[0]
            if (failure?.kind === 'expr') return this.calls.isDirectAlwaysThrowExpr(callee, failure.expr)
            return failure?.kind === 'branch' && failure.hasElseOrOtherwise && failure.branches.every(b => fails(b.body))
        }
        if (check?.kind !== 'unary_not' || check.operand.kind !== 'call' || check.operand.calleeName !== 'isnumeric' ||
            check.operand.args[0]?.kind !== 'var' || check.operand.args[0].name !== callee.inputParams[0] ||
            !fails(first.branches[0].body)) return false
        return true
    }

    private analyze (sc: BoundScopeFieldIR): Summary {
        const memo = this.summaries.get(sc.scopeKey)
        if (memo != null) return memo
        const empty: Summary = { outputs: [], required: [] }
        this.summaries.set(sc.scopeKey, empty)
        if (sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation) return empty
        const builtin = (name: string): boolean => this.calls.getBound(sc, name) === 'external' &&
            !this.calls.isBuiltinShadowedInWorkspace(sc, name)
        const exits: Array<Set<string>> = []
        const written = new Set<string>()
        collectWrittenVarsInStmts(sc.statements, written)
        const block = (body: readonly FieldStmt[], initial: Set<string>): Set<string> | undefined => {
            let facts = initial
            const forget = (name: string): void => {
                for (const key of facts) if (key === name || key.startsWith(name + '.')) facts.delete(key)
            }
            const evaluate = (expr: FieldExpr): readonly boolean[] => {
                if (expr.kind === 'short_circuit' || expr.kind === 'anonymous_func') return []
                someFieldExprChild(expr, (child, mode) => {
                    if (mode === 'eager') evaluate(child)
                    return false
                })
                const key = path(expr)
                let proven = key != null ? facts.has(key) : isProvenNonCellValueExpr(expr, builtin)
                if (expr.kind === 'composite') {
                    // An integer power requires a non-cell base on success.
                    const base = expr.subExprs.length === 1 ? path(expr.subExprs[0]) : undefined
                    if (base != null && /^[\w.]+\s*\.?\^\s*\d+$/.test(expr.rawText)) {
                        if (isTrackableLocalVar(sc, base.split('.')[0])) facts.add(base)
                        proven = true
                    } else if (expr.rawText.startsWith('[') && expr.rawText.endsWith(']')) {
                        proven = expr.subExprs.length === 0 || expr.subExprs.every(e => this.known.has(e))
                    } else {
                        proven = proven && expr.subExprs.length > 0 && expr.subExprs.every(e => this.known.has(e))
                    }
                }
                if (expr.kind === 'call') {
                    const target = this.calls.getBound(sc, expr.calleeName)
                    if (typeof target === 'object') {
                        const callee = this.analyze(target)
                        if (target.hasCallerWorkspaceMutation) facts.clear()
                        const firstCsl = expr.args.findIndex(a => mayExpandAsCslArg(a))
                        for (const { index, suffix } of callee.required) {
                            if (firstCsl >= 0 && firstCsl <= index) continue
                            const arg = expr.args[index]
                            const root = arg != null ? path(arg) : undefined
                            if (root != null && isTrackableLocalVar(sc, root.split('.')[0])) facts.add(root + suffix)
                        }
                        if (callee.outputs[0]) this.known.add(expr)
                        return callee.outputs
                    }
                    if (['double', 'single'].includes(expr.calleeName) && expr.args.length === 1 && builtin(expr.calleeName)) {
                        const arg = path(expr.args[0])
                        if (arg != null && isTrackableLocalVar(sc, arg.split('.')[0])) facts.add(arg)
                    }
                }
                if (proven) this.known.add(expr)
                return [proven]
            }
            for (const stmt of body) {
                if (stmt.kind === 'return') {
                    exits.push(facts)
                    return
                }
                if (stmt.kind === 'branch') {
                    const live = stmt.branches.flatMap(arm => {
                        const out = block(arm.body, new Set(facts))
                        return out == null ? [] : [out]
                    })
                    if (!stmt.hasElseOrOtherwise) live.push(facts)
                    if (live.length === 0) return
                    facts = intersect(live)
                } else if (stmt.kind === 'assign' || stmt.kind === 'multi_assign') {
                    const outputs = evaluate(stmt.rhs)
                    const targets = stmt.kind === 'assign' ? [stmt.lhs] : stmt.targets
                    for (const [i, lhs] of targets.entries()) {
                        const root = collectLhsRootVar(lhs)
                        if (root == null) continue
                        // Parenthesis assignment preserves an existing numeric array only when the RHS is also non-cell
                        // (an empty numeric array like `[]` converts to cell upon `a(1:2) = {1, 2}`).
                        if (lhs.kind === 'indexed' && lhs.indexKind === 'paren' && lhs.staticPrefix.length === 0 &&
                            lhs.trailingStatic.length === 0 && !lhs.hasTrailingDynamic && facts.has(root) && outputs[i]) continue
                        forget(root)
                        if (lhs.kind === 'var' && outputs[i] && isTrackableLocalVar(sc, root)) facts.add(root)
                    }
                } else if (stmt.kind === 'expr') {
                    evaluate(stmt.expr)
                } else if (stmt.kind === 'bare_load' || stmt.kind === 'clear') {
                    facts.clear()
                } else {
                    const changed = new Set<string>()
                    collectWrittenVarsInStmts([stmt], changed)
                    for (const name of changed) forget(name)
                    // A loop or try can exit before a later assignment.
                    if (stmt.kind === 'loop' || stmt.kind === 'try_catch') exits.push(new Set(facts))
                }
            }
            return facts
        }
        const end = block(sc.statements, new Set())
        if (end != null) exits.push(end)
        const shared = intersect(exits)
        const required = [...shared].flatMap(key => {
            const root = key.split('.')[0]
            const index = sc.inputParams.indexOf(root)
            return index >= 0 && !written.has(root) && isTrackableLocalVar(sc, root)
                ? [{ index, suffix: key.slice(root.length) }]
                : []
        })
        const summary = { outputs: sc.outputParams.map(name => name != null && shared.has(name)), required }
        this.summaries.set(sc.scopeKey, summary)
        return summary
    }
}
