// Copyright 2026 The MathWorks, Inc.

import type { BoundScopeFieldIR, FieldExpr, FieldStmt } from './FieldIR'
import { collectWrittenVarsInStmts } from './FieldPathExtractor'
import { someFieldExprChild, someFieldStmtChild } from './FieldControlFlow'

/** Resolve a row callback only when every invocation passes the same row
 * of an unchanged table. The column index stays local to each call site. */
export function callbackTable (scope: BoundScopeFieldIR, index: number): number | undefined {
    const handle = scope.inputParams[index]
    if (handle == null || scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation || scope.nestedSharedVars.has(handle)) return
    const written = new Set<string>(scope.nestedMutatedVars)
    collectWrittenVarsInStmts(scope.statements, written)
    if (written.has(handle)) return
    let table: number | undefined
    const check = (body: readonly FieldStmt[], bindings: Map<string, number>, counter?: string): boolean => {
        const inspect = (expr: FieldExpr): boolean => {
            if (expr.kind === 'var' && expr.name === handle) return true
            if (expr.kind === 'indexed_access' && expr.base.kind === 'var' && expr.base.name === handle) {
                const first = expr.indexExprs[0]
                const source = first?.kind === 'var' ? bindings.get(first.name) : undefined
                if (expr.indexKind !== 'paren' || expr.trailingSegments.length !== 0 || source == null ||
                    (table != null && table !== source)) return true
                table = source
                return expr.indexExprs.some(inspect)
            }
            return someFieldExprChild(expr, inspect)
        }
        for (const stmt of body) {
            const changed = new Set<string>()
            collectWrittenVarsInStmts([stmt], changed)
            if (stmt.kind === 'loop') for (const key of changed) bindings.delete(key)
            if (someFieldStmtChild(stmt, {
                onExpr: inspect,
                onBlock: nested => check(nested, new Map(bindings), stmt.kind !== 'loop'
                    ? counter
                    : stmt.loopKind === 'for' && stmt.iterOrCondExpr?.kind === 'composite' &&
                        /^\s*1\s*:\s*\w+\s*$/.test(stmt.iterOrCondExpr.rawText)
                        ? stmt.loopVar
                        : undefined),
                includeStructMergeFallback: false
            })) return true
            for (const key of changed) bindings.delete(key)
            if (stmt.kind !== 'assign' || stmt.lhs.kind !== 'var' || stmt.rhs.kind !== 'indexed_access') continue
            const slice = stmt.rhs
            const [row, col] = slice.indexExprs
            if (slice.indexKind !== 'paren' || slice.base.kind !== 'var' || slice.trailingSegments.length !== 0 ||
                slice.indexExprs.length !== 2 || row.kind !== 'var' || row.name !== counter ||
                col.kind !== 'composite' || col.rawText.trim() !== ':' || written.has(slice.base.name)) continue
            const input = scope.inputParams.indexOf(slice.base.name)
            if (input >= 0 && input < index) bindings.set(stmt.lhs.name, input)
        }
        return false
    }
    if (!check(scope.statements, new Map())) return table
}

/** The callback already evaluates the row against the actual cell columns.
 * Skip the generic table edge only if no other use can expose its values. */
export function onlyCallbackRows (scope: BoundScopeFieldIR, table: number, callback: number, primitive: boolean[]): boolean {
    const name = scope.inputParams[table]
    const handle = scope.inputParams[callback]
    if (
        name == null ||
        handle == null ||
        scope.hasSelfWorkspaceMutation ||
        scope.hasCallerWorkspaceMutation ||
        scope.nestedSharedVars.has(name) ||
        scope.nestedSharedVars.has(handle)
    ) return false
    let row: string | undefined
    let slice: FieldExpr | undefined
    const find = (block: readonly FieldStmt[]): boolean => block.some(stmt => {
        if (stmt.kind === 'assign' && stmt.lhs.kind === 'var' && stmt.rhs.kind === 'indexed_access' &&
            stmt.rhs.base.kind === 'var' && stmt.rhs.base.name === name) {
            if (row != null || stmt.rhs.indexKind !== 'paren' || stmt.rhs.trailingSegments.length !== 0) return true
            row = stmt.lhs.name
            slice = stmt.rhs
        }
        return someFieldStmtChild(stmt, { onExpr: () => false, onBlock: find, includeStructMergeFallback: false })
    })
    if (find(scope.statements) || row == null || scope.outputParams.includes(row) || scope.outputParams.includes(name) || scope.nestedSharedVars.has(row)) return false
    const inspect = (expr: FieldExpr, allowedTopLevelCall?: FieldExpr): boolean => {
        if (expr === slice) return false
        if (expr.kind === 'var') return expr.name === name || expr.name === row
        if (expr.kind === 'dotted_access') return expr.rootName === name || expr.rootName === row
        if (expr.kind === 'call' && expr.calleeName === 'size' && expr.args[0]?.kind === 'var' &&
            expr.args[0].name === name) return expr.args.slice(1).some(arg => inspect(arg))
        if (expr.kind === 'indexed_access' && expr.base.kind === 'var' && expr.trailingSegments.length === 0) {
            const first = expr.indexExprs[0]
            if (expr === allowedTopLevelCall && expr.base.name === handle && first?.kind === 'var' && first.name === row) {
                return expr.indexExprs.slice(1).some(arg => inspect(arg))
            }
            if (expr.base.name === row && expr.indexKind === 'brace' && expr.indexExprs.length === 1 &&
                first.kind === 'literal' && first.numericValue != null && primitive[first.numericValue - 1]) return false
        }
        return someFieldExprChild(expr, child => inspect(child))
    }
    const escapes = (block: readonly FieldStmt[]): boolean => block.some(stmt => {
        const changed = new Set<string>()
        if (stmt.kind === 'assign' || stmt.kind === 'multi_assign') {
            collectWrittenVarsInStmts([stmt], changed)
            if (changed.has(row as string) && (stmt.kind !== 'assign' || stmt.rhs !== slice)) return true
        }
        const topLevelCall = stmt.kind === 'expr' ? stmt.expr : undefined
        return someFieldStmtChild(stmt, {
            onExpr: expr => inspect(expr, topLevelCall),
            onBlock: escapes,
            includeStructMergeFallback: false
        })
    })
    return !escapes(scope.statements)
}
