// Copyright 2026 The MathWorks, Inc.

import {
    AssignLhsTarget,
    deriveStructLiteralShape,
    FieldCallExpr,
    FieldExpr,
    FieldStmt,
    isProvenNonCellValueExpr,
    reanalyzeFieldScope,
    ScopeFieldIR
} from './FieldPathExtractor'
import type { FieldCallTarget } from './FieldCallAnalysis'

export interface FieldCallSelectionBinding {
    readonly get: (callerScope: ScopeFieldIR, calleeName: string) => FieldCallTarget | undefined
    readonly isBuiltinShadowedInWorkspace: (scope: ScopeFieldIR, builtinName: string) => boolean
}

/** Selects specialized or ordinary statements for one resolved field-analysis attempt. */
export class FieldCallSelection {
    constructor (private readonly binding: FieldCallSelectionBinding) {}

    selectScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, ScopeFieldIR> {
        const selected = new Map<string, ScopeFieldIR>()
        for (const scope of scopes.values()) {
            const statements = this.selectStatements(scope, scope.statements)
            selected.set(scope.scopeKey, statements === scope.statements ? scope : reanalyzeFieldScope(scope, statements))
        }
        return selected
    }

    private selectCall (scope: ScopeFieldIR, call: FieldCallExpr): FieldCallExpr {
        const args = this.selectExprs(scope, call.args)
        return args === call.args ? call : { ...call, args }
    }

    private selectExprs (scope: ScopeFieldIR, exprs: readonly FieldExpr[]): readonly FieldExpr[] {
        let changed = false
        const selected = exprs.map(expr => {
            const next = this.selectExpr(scope, expr)
            changed ||= next !== expr
            return next
        })
        return changed ? selected : exprs
    }

    private selectExpr (scope: ScopeFieldIR, expr: FieldExpr): FieldExpr {
        if ('originalCall' in expr && expr.originalCall != null) {
            const calleeName = expr.originalCall.calleeName
            if (
                this.binding.get(scope, calleeName) !== 'external' ||
                this.binding.isBuiltinShadowedInWorkspace(scope, calleeName)
            ) {
                return this.selectCall(scope, expr.originalCall)
            }
        }

        switch (expr.kind) {
            case 'call':
                return this.selectCall(scope, expr)
            case 'struct_literal': {
                let operandsChanged = false
                const operands = expr.operands.map(operand => {
                    const keyExpr = this.selectExpr(scope, operand.keyExpr)
                    const valueExpr = operand.valueExpr != null ? this.selectExpr(scope, operand.valueExpr) : undefined
                    if (keyExpr === operand.keyExpr && valueExpr === operand.valueExpr) {
                        return operand
                    }
                    operandsChanged = true
                    return { ...operand, keyExpr, valueExpr }
                })
                const conversionArg = expr.conversionArg != null ? this.selectExpr(scope, expr.conversionArg) : undefined
                const { shape, shapeReason } = expr.shape === 'conversion'
                    ? { shape: expr.shape, shapeReason: expr.shapeReason }
                    : deriveStructLiteralShape(
                        operands,
                        value => isProvenNonCellValueExpr(
                            value,
                            name => this.binding.get(scope, name) === 'external' &&
                                !this.binding.isBuiltinShadowedInWorkspace(scope, name)
                        )
                    )
                return !operandsChanged && conversionArg === expr.conversionArg && shape === expr.shape && shapeReason === expr.shapeReason
                    ? expr
                    : { ...expr, operands, conversionArg, shape, shapeReason }
            }
            case 'isfield':
            case 'rmfield': {
                const base = this.selectExpr(scope, expr.base)
                const dynamicKey = expr.dynamicKey != null ? this.selectExpr(scope, expr.dynamicKey) : undefined
                return base === expr.base && dynamicKey === expr.dynamicKey ? expr : { ...expr, base, dynamicKey }
            }
            case 'fieldnames': {
                const base = this.selectExpr(scope, expr.base)
                return base === expr.base ? expr : { ...expr, base }
            }
            case 'setfield':
            case 'getfield':
            case 'orderfields': {
                const allArgs = this.selectExprs(scope, expr.allArgs)
                if (allArgs === expr.allArgs) {
                    return expr
                }
                const base = allArgs[0]
                if (expr.kind === 'orderfields') {
                    return { ...expr, allArgs, base }
                }
                if (expr.kind === 'setfield') {
                    return { ...expr, allArgs, base, valueExpr: allArgs[allArgs.length - 1] }
                }
                return { ...expr, allArgs, base }
            }
            case 'dynamic_field': {
                const base = this.selectExpr(scope, expr.base)
                const keyExpr = this.selectExpr(scope, expr.keyExpr)
                return base === expr.base && keyExpr === expr.keyExpr ? expr : { ...expr, base, keyExpr }
            }
            case 'indexed_access': {
                const base = this.selectExpr(scope, expr.base)
                const indexExprs = this.selectExprs(scope, expr.indexExprs)
                let trailingChanged = false
                const trailingSegments = expr.trailingSegments.map(segment => {
                    if (segment.kind === 'dynamic') {
                        const keyExpr = this.selectExpr(scope, segment.keyExpr)
                        trailingChanged ||= keyExpr !== segment.keyExpr
                        return keyExpr === segment.keyExpr ? segment : { ...segment, keyExpr }
                    }
                    if (segment.kind === 'index') {
                        const indices = this.selectExprs(scope, segment.indexExprs)
                        trailingChanged ||= indices !== segment.indexExprs
                        return indices === segment.indexExprs ? segment : { ...segment, indexExprs: indices }
                    }
                    return segment
                })
                return base === expr.base && indexExprs === expr.indexExprs && !trailingChanged
                    ? expr
                    : { ...expr, base, indexExprs, trailingSegments }
            }
            case 'cell_literal': {
                const elements = this.selectExprs(scope, expr.elements)
                return elements === expr.elements ? expr : { ...expr, elements }
            }
            case 'anonymous_func': {
                const bodyExpr = this.selectExpr(scope, expr.bodyExpr)
                return bodyExpr === expr.bodyExpr ? expr : { ...expr, bodyExpr }
            }
            case 'short_circuit': {
                const operands = this.selectExprs(scope, expr.operands)
                return operands === expr.operands ? expr : { ...expr, operands }
            }
            case 'unary_not': {
                const operand = this.selectExpr(scope, expr.operand)
                return operand === expr.operand ? expr : { ...expr, operand }
            }
            case 'composite': {
                const subExprs = this.selectExprs(scope, expr.subExprs)
                return subExprs === expr.subExprs ? expr : { ...expr, subExprs }
            }
            default:
                return expr
        }
    }

    private selectTarget (scope: ScopeFieldIR, target: AssignLhsTarget): AssignLhsTarget {
        if (target.kind === 'dynamic_field') {
            const keyExpr = this.selectExpr(scope, target.keyExpr)
            const trailingExprs = target.trailingExprs != null ? this.selectExprs(scope, target.trailingExprs) : undefined
            return keyExpr === target.keyExpr && trailingExprs === target.trailingExprs
                ? target
                : { ...target, keyExpr, trailingExprs }
        }
        if (target.kind === 'indexed') {
            const indexExprs = this.selectExprs(scope, target.indexExprs)
            return indexExprs === target.indexExprs ? target : { ...target, indexExprs }
        }
        return target
    }

    private selectStatements (scope: ScopeFieldIR, statements: readonly FieldStmt[]): readonly FieldStmt[] {
        let changed = false
        const selected: FieldStmt[] = []
        for (const statement of statements) {
            const next = this.selectStatement(scope, statement)
            changed ||= next.length !== 1 || next[0] !== statement
            selected.push(...next)
        }
        return changed ? selected : statements
    }

    private selectStatement (scope: ScopeFieldIR, statement: FieldStmt): readonly FieldStmt[] {
        switch (statement.kind) {
            case 'assign': {
                const lhs = this.selectTarget(scope, statement.lhs)
                const rhs = this.selectExpr(scope, statement.rhs)
                return [lhs === statement.lhs && rhs === statement.rhs ? statement : { ...statement, lhs, rhs }]
            }
            case 'multi_assign': {
                let targetsChanged = false
                const targets = statement.targets.map(target => {
                    const next = this.selectTarget(scope, target)
                    targetsChanged ||= next !== target
                    return next
                })
                const rhs = this.selectExpr(scope, statement.rhs)
                return [!targetsChanged && rhs === statement.rhs ? statement : { ...statement, targets, rhs }]
            }
            case 'expr': {
                const expr = this.selectExpr(scope, statement.expr)
                return [expr === statement.expr ? statement : { ...statement, expr }]
            }
            case 'branch': {
                const switchExpr = statement.switchExpr != null ? this.selectExpr(scope, statement.switchExpr) : undefined
                let branchesChanged = false
                const branches = statement.branches.map(branch => {
                    const condExpr = branch.condExpr != null ? this.selectExpr(scope, branch.condExpr) : undefined
                    const body = this.selectStatements(scope, branch.body)
                    branchesChanged ||= condExpr !== branch.condExpr || body !== branch.body
                    return condExpr === branch.condExpr && body === branch.body ? branch : { ...branch, condExpr, body }
                })
                return [switchExpr === statement.switchExpr && !branchesChanged ? statement : { ...statement, switchExpr, branches }]
            }
            case 'loop': {
                const iterOrCondExpr = statement.iterOrCondExpr != null ? this.selectExpr(scope, statement.iterOrCondExpr) : undefined
                const body = this.selectStatements(scope, statement.body)
                return [iterOrCondExpr === statement.iterOrCondExpr && body === statement.body
                    ? statement
                    : { ...statement, iterOrCondExpr, body }]
            }
            case 'try_catch': {
                const tryBody = this.selectStatements(scope, statement.tryBody)
                const catchBody = statement.catchBody != null ? this.selectStatements(scope, statement.catchBody) : undefined
                return [tryBody === statement.tryBody && catchBody === statement.catchBody
                    ? statement
                    : { ...statement, tryBody, catchBody }]
            }
            case 'struct_merge': {
                const fallbackStmts = this.selectStatements(scope, statement.fallbackStmts)
                if (statement.requiredBuiltins.some(name => this.binding.isBuiltinShadowedInWorkspace(scope, name))) {
                    return fallbackStmts
                }
                const srcExpr = this.selectExpr(scope, statement.srcExpr)
                return [srcExpr === statement.srcExpr && fallbackStmts === statement.fallbackStmts
                    ? statement
                    : { ...statement, srcExpr, fallbackStmts }]
            }
            default:
                return [statement]
        }
    }
}
