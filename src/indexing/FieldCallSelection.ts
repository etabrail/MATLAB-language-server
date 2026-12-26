// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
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

const EMPTY_BOUND_PARAMS: ReadonlySet<string> = new Set()

/** Selects specialized or ordinary statements for one resolved field-analysis attempt. */
export class FieldCallSelection {
    constructor (private readonly binding: FieldCallSelectionBinding) {}

    selectScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, ScopeFieldIR> {
        const selected = new Map<string, ScopeFieldIR>()
        for (const scope of scopes.values()) {
            const statements = this.selectStatements(scope, scope.statements, EMPTY_BOUND_PARAMS)
            let defaultsChanged = false
            const positionalParamDefaults = scope.positionalParamDefaults.map(posDef => {
                const defaultExpr = this.selectExpr(scope, posDef.defaultExpr, EMPTY_BOUND_PARAMS)
                if (defaultExpr === posDef.defaultExpr) {
                    return posDef
                }
                defaultsChanged = true
                return { ...posDef, defaultExpr }
            })
            const nameValueParams = scope.nameValueParams.map(nvParam => {
                let fieldsChanged = false
                const fields = nvParam.fields.map(f => {
                    if (f.defaultExpr == null) {
                        return f
                    }
                    const defaultExpr = this.selectExpr(scope, f.defaultExpr, EMPTY_BOUND_PARAMS)
                    if (defaultExpr === f.defaultExpr) {
                        return f
                    }
                    fieldsChanged = true
                    defaultsChanged = true
                    return { ...f, defaultExpr }
                })
                return fieldsChanged ? { ...nvParam, fields } : nvParam
            })
            if (statements === scope.statements && !defaultsChanged) {
                selected.set(scope.scopeKey, scope)
            } else {
                selected.set(scope.scopeKey, reanalyzeFieldScope(scope, statements, {
                    nameValueParams,
                    positionalParamDefaults
                }))
            }
        }
        return selected
    }

    private selectConstantBuiltin (
        scope: ScopeFieldIR,
        name: 'true' | 'false' | 'Inf' | 'NaN',
        range: Range,
        boundLambdaParams: ReadonlySet<string>,
        promoteHelperToCall: boolean
    ): FieldExpr | null {
        if (scope.localVarNames.has(name) || boundLambdaParams.has(name)) {
            return null
        }
        const resolved = this.binding.get(scope, name)
        if (
            resolved === 'external' &&
            !scope.hasWildcardImport &&
            !this.binding.isBuiltinShadowedInWorkspace(scope, name)
        ) {
            return {
                kind: 'literal',
                scalarType: 'numeric_or_logical',
                logicalValue: name === 'true' ? true : name === 'false' ? false : undefined,
                numericText: name === 'Inf' || name === 'NaN' ? name : undefined,
                range
            }
        }
        if (
            promoteHelperToCall &&
            resolved != null &&
            resolved !== 'external' &&
            resolved !== 'ambiguous' &&
            resolved !== 'unavailable'
        ) {
            return {
                kind: 'call',
                calleeName: name,
                calleeComponents: [{ name, range }],
                args: [],
                isCommandSyntax: false,
                range,
                rawText: name
            }
        }
        return null
    }

    private selectCall (scope: ScopeFieldIR, call: FieldCallExpr, boundLambdaParams: ReadonlySet<string>): FieldCallExpr {
        const args = this.selectExprs(scope, call.args, boundLambdaParams)
        return args === call.args ? call : { ...call, args }
    }

    private selectExprs (
        scope: ScopeFieldIR,
        exprs: readonly FieldExpr[],
        boundLambdaParams: ReadonlySet<string>
    ): readonly FieldExpr[] {
        let changed = false
        const selected = exprs.map(expr => {
            const next = this.selectExpr(scope, expr, boundLambdaParams)
            changed ||= next !== expr
            return next
        })
        return changed ? selected : exprs
    }

    private selectExpr (
        scope: ScopeFieldIR,
        expr: FieldExpr,
        boundLambdaParams: ReadonlySet<string>
    ): FieldExpr {
        if ('originalCall' in expr && expr.originalCall != null) {
            const calleeName = expr.originalCall.calleeName
            if (
                scope.localVarNames.has(calleeName) ||
                boundLambdaParams.has(calleeName) ||
                this.binding.get(scope, calleeName) !== 'external' ||
                this.binding.isBuiltinShadowedInWorkspace(scope, calleeName)
            ) {
                return this.selectCall(scope, expr.originalCall, boundLambdaParams)
            }
        }

        switch (expr.kind) {
            case 'var': {
                if (expr.name === 'true' || expr.name === 'false' || expr.name === 'Inf' || expr.name === 'NaN') {
                    return this.selectConstantBuiltin(scope, expr.name, expr.range, boundLambdaParams, true) ?? expr
                }
                return expr
            }
            case 'call': {
                if ((expr.calleeName === 'true' || expr.calleeName === 'false' || expr.calleeName === 'Inf' || expr.calleeName === 'NaN') && expr.args.length === 0) {
                    const constant = this.selectConstantBuiltin(scope, expr.calleeName, expr.range, boundLambdaParams, false)

                    if (constant != null) {
                        return constant
                    }
                }
                return this.selectCall(scope, expr, boundLambdaParams)
            }
            case 'struct_literal': {
                let operandsChanged = false
                const operands = expr.operands.map(operand => {
                    const keyExpr = this.selectExpr(scope, operand.keyExpr, boundLambdaParams)
                    const valueExpr = operand.valueExpr != null ? this.selectExpr(scope, operand.valueExpr, boundLambdaParams) : undefined
                    if (keyExpr === operand.keyExpr && valueExpr === operand.valueExpr) {
                        return operand
                    }
                    operandsChanged = true
                    return { ...operand, keyExpr, valueExpr }
                })
                const { shape, shapeReason } = deriveStructLiteralShape(
                    operands,
                    value => isProvenNonCellValueExpr(
                        value,
                        name => !boundLambdaParams.has(name) &&
                            this.binding.get(scope, name) === 'external' &&
                            !this.binding.isBuiltinShadowedInWorkspace(scope, name)
                    )
                )
                return !operandsChanged && shape === expr.shape && shapeReason === expr.shapeReason
                    ? expr
                    : { ...expr, operands, shape, shapeReason }
            }
            case 'struct_conversion': {
                const valueExpr = this.selectExpr(scope, expr.valueExpr, boundLambdaParams)
                return valueExpr === expr.valueExpr ? expr : { ...expr, valueExpr }
            }
            case 'isfield':
            case 'rmfield': {
                const base = this.selectExpr(scope, expr.base, boundLambdaParams)
                const dynamicKey = expr.dynamicKey != null ? this.selectExpr(scope, expr.dynamicKey, boundLambdaParams) : undefined
                return base === expr.base && dynamicKey === expr.dynamicKey ? expr : { ...expr, base, dynamicKey }
            }
            case 'fieldnames': {
                const base = this.selectExpr(scope, expr.base, boundLambdaParams)
                return base === expr.base ? expr : { ...expr, base }
            }
            case 'setfield':
            case 'getfield':
            case 'orderfields': {
                const allArgs = this.selectExprs(scope, expr.allArgs, boundLambdaParams)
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
                const base = this.selectExpr(scope, expr.base, boundLambdaParams)
                const keyExpr = this.selectExpr(scope, expr.keyExpr, boundLambdaParams)
                return base === expr.base && keyExpr === expr.keyExpr ? expr : { ...expr, base, keyExpr }
            }
            case 'indexed_access': {
                const base = this.selectExpr(scope, expr.base, boundLambdaParams)
                const indexExprs = this.selectExprs(scope, expr.indexExprs, boundLambdaParams)
                let trailingChanged = false
                const trailingSegments = expr.trailingSegments.map(segment => {
                    if (segment.kind === 'dynamic') {
                        const keyExpr = this.selectExpr(scope, segment.keyExpr, boundLambdaParams)
                        trailingChanged ||= keyExpr !== segment.keyExpr
                        return keyExpr === segment.keyExpr ? segment : { ...segment, keyExpr }
                    }
                    if (segment.kind === 'index') {
                        const indices = this.selectExprs(scope, segment.indexExprs, boundLambdaParams)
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
                const elements = this.selectExprs(scope, expr.elements, boundLambdaParams)
                return elements === expr.elements ? expr : { ...expr, elements }
            }
            case 'anonymous_func': {
                const innerParams = expr.params.length > 0
                    ? new Set([...boundLambdaParams, ...expr.params])
                    : boundLambdaParams
                const bodyExpr = this.selectExpr(scope, expr.bodyExpr, innerParams)
                return bodyExpr === expr.bodyExpr ? expr : { ...expr, bodyExpr }
            }
            case 'short_circuit': {
                const operands = this.selectExprs(scope, expr.operands, boundLambdaParams)
                return operands === expr.operands ? expr : { ...expr, operands }
            }
            case 'unary_not': {
                const operand = this.selectExpr(scope, expr.operand, boundLambdaParams)
                return operand === expr.operand ? expr : { ...expr, operand }
            }
            case 'name_value_arg': {
                const valueExpr = this.selectExpr(scope, expr.valueExpr, boundLambdaParams)
                return valueExpr === expr.valueExpr ? expr : { ...expr, valueExpr }
            }
            case 'composite': {
                const subExprs = this.selectExprs(scope, expr.subExprs, boundLambdaParams)
                const isNonShadowedBuiltin = (name: string): boolean =>
                    !boundLambdaParams.has(name) &&
                    this.binding.get(scope, name) === 'external' &&
                    !this.binding.isBuiltinShadowedInWorkspace(scope, name)
                let isProvenNonCellScalar = expr.isProvenNonCellScalar
                if (expr.transpose === true && subExprs.length === 1) {
                    isProvenNonCellScalar = isProvenNonCellValueExpr(subExprs[0], isNonShadowedBuiltin)
                } else if (expr.rawText.trimStart().startsWith('[')) {
                    isProvenNonCellScalar = subExprs.length === 0 || subExprs.every(e => isProvenNonCellValueExpr(e, isNonShadowedBuiltin))
                }
                return subExprs === expr.subExprs && isProvenNonCellScalar === expr.isProvenNonCellScalar
                    ? expr
                    : { ...expr, subExprs, isProvenNonCellScalar }
            }
            default:
                return expr
        }
    }

    private selectTarget (
        scope: ScopeFieldIR,
        target: AssignLhsTarget,
        boundLambdaParams: ReadonlySet<string>
    ): AssignLhsTarget {
        if (target.kind === 'dynamic_field') {
            const keyExpr = this.selectExpr(scope, target.keyExpr, boundLambdaParams)
            const trailingExprs = target.trailingExprs != null
                ? this.selectExprs(scope, target.trailingExprs, boundLambdaParams)
                : undefined
            return keyExpr === target.keyExpr && trailingExprs === target.trailingExprs
                ? target
                : { ...target, keyExpr, trailingExprs }
        }
        if (target.kind === 'indexed') {
            const indexExprs = this.selectExprs(scope, target.indexExprs, boundLambdaParams)
            return indexExprs === target.indexExprs ? target : { ...target, indexExprs }
        }
        return target
    }

    private selectStatements (
        scope: ScopeFieldIR,
        statements: readonly FieldStmt[],
        boundLambdaParams: ReadonlySet<string>
    ): readonly FieldStmt[] {
        let changed = false
        const selected: FieldStmt[] = []
        for (const statement of statements) {
            const next = this.selectStatement(scope, statement, boundLambdaParams)
            changed ||= next.length !== 1 || next[0] !== statement
            selected.push(...next)
        }
        return changed ? selected : statements
    }

    private selectStatement (
        scope: ScopeFieldIR,
        statement: FieldStmt,
        boundLambdaParams: ReadonlySet<string>
    ): readonly FieldStmt[] {
        switch (statement.kind) {
            case 'assign': {
                const lhs = this.selectTarget(scope, statement.lhs, boundLambdaParams)
                const rhs = this.selectExpr(scope, statement.rhs, boundLambdaParams)
                return [lhs === statement.lhs && rhs === statement.rhs ? statement : { ...statement, lhs, rhs }]
            }
            case 'multi_assign': {
                let targetsChanged = false
                const targets = statement.targets.map(target => {
                    const next = this.selectTarget(scope, target, boundLambdaParams)
                    targetsChanged ||= next !== target
                    return next
                })
                const rhs = this.selectExpr(scope, statement.rhs, boundLambdaParams)
                return [!targetsChanged && rhs === statement.rhs ? statement : { ...statement, targets, rhs }]
            }
            case 'expr': {
                const expr = this.selectExpr(scope, statement.expr, boundLambdaParams)
                return [expr === statement.expr ? statement : { ...statement, expr }]
            }
            case 'branch': {
                const switchExpr = statement.switchExpr != null
                    ? this.selectExpr(scope, statement.switchExpr, boundLambdaParams)
                    : undefined
                let branchesChanged = false
                const branches = statement.branches.map(branch => {
                    const condExpr = branch.condExpr != null
                        ? this.selectExpr(scope, branch.condExpr, boundLambdaParams)
                        : undefined
                    const body = this.selectStatements(scope, branch.body, boundLambdaParams)
                    branchesChanged ||= condExpr !== branch.condExpr || body !== branch.body
                    return condExpr === branch.condExpr && body === branch.body ? branch : { ...branch, condExpr, body }
                })
                return [switchExpr === statement.switchExpr && !branchesChanged ? statement : { ...statement, switchExpr, branches }]
            }
            case 'loop': {
                const iterOrCondExpr = statement.iterOrCondExpr != null
                    ? this.selectExpr(scope, statement.iterOrCondExpr, boundLambdaParams)
                    : undefined
                const body = this.selectStatements(scope, statement.body, boundLambdaParams)
                return [iterOrCondExpr === statement.iterOrCondExpr && body === statement.body
                    ? statement
                    : { ...statement, iterOrCondExpr, body }]
            }
            case 'try_catch': {
                const tryBody = this.selectStatements(scope, statement.tryBody, boundLambdaParams)
                const catchBody = this.selectStatements(scope, statement.catchBody, boundLambdaParams)
                return [tryBody === statement.tryBody && catchBody === statement.catchBody
                    ? statement
                    : { ...statement, tryBody, catchBody }]
            }
            case 'struct_merge': {
                const fallbackStmts = this.selectStatements(scope, statement.fallbackStmts, boundLambdaParams)
                if (statement.requiredBuiltins.some(name => this.binding.isBuiltinShadowedInWorkspace(scope, name))) {
                    return fallbackStmts
                }
                const srcExpr = this.selectExpr(scope, statement.srcExpr, boundLambdaParams)
                return [srcExpr === statement.srcExpr && fallbackStmts === statement.fallbackStmts
                    ? statement
                    : { ...statement, srcExpr, fallbackStmts }]
            }
            default:
                return [statement]
        }
    }
}
