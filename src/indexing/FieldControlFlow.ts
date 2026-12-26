// Copyright 2026 The MathWorks, Inc.

import type { AssignLhsTarget, FieldExpr, FieldStmt } from './FieldPathExtractor'

export type FieldExprEvaluation = 'eager' | 'deferred'

export interface LogicalOutcome {
    readonly canBeTrue: boolean
    readonly canBeFalse: boolean
    readonly canThrow: boolean
}

export const TRUE_LOGICAL_OUTCOME: LogicalOutcome = {
    canBeTrue: true,
    canBeFalse: false,
    canThrow: false
}

export const FALSE_LOGICAL_OUTCOME: LogicalOutcome = {
    canBeTrue: false,
    canBeFalse: true,
    canThrow: false
}

export const UNKNOWN_LOGICAL_OUTCOME: LogicalOutcome = {
    canBeTrue: true,
    canBeFalse: true,
    canThrow: false
}

export const ALWAYS_THROW_OUTCOME: LogicalOutcome = {
    canBeTrue: false,
    canBeFalse: false,
    canThrow: true
}

export function alwaysThrowsOutcome (outcome: LogicalOutcome): boolean {
    return outcome.canThrow && !outcome.canBeTrue && !outcome.canBeFalse
}
export type FieldStaticValue =
    | { readonly kind: 'number', readonly value: number }
    | { readonly kind: 'logical', readonly value: boolean }
    | { readonly kind: 'char' | 'string', readonly value: string }

export type SwitchCaseMatch = 'match' | 'miss' | 'unknown'

/** Returns only literal values whose MATLAB type and content are known without executing the expression. */
export function staticFieldValue (expr: FieldExpr | undefined): FieldStaticValue | null {
    if (expr?.kind !== 'literal') {
        return null
    }
    if (expr.logicalValue != null) {
        return { kind: 'logical', value: expr.logicalValue }
    }
    if (expr.numericValue != null) {
        return { kind: 'number', value: expr.numericValue }
    }
    if (expr.scalarType === 'string' && expr.stringValue != null && expr.quoteStyle != null) {
        return { kind: expr.quoteStyle === 'single' ? 'char' : 'string', value: expr.stringValue }
    }
    return null
}

/** Compares the small set of non-overloaded switch values supported by the static evaluator. */
export function compareStaticFieldValues (selector: FieldStaticValue | null, candidate: FieldStaticValue | null): SwitchCaseMatch {
    if (selector == null || candidate == null || selector.kind !== candidate.kind) {
        return 'unknown'
    }
    return selector.value === candidate.value ? 'match' : 'miss'
}

/** Matches scalar and nonempty literal-cell switch alternatives without discarding unknown comparisons. */
export function compareStaticSwitchCase (selector: FieldStaticValue | null, condition: FieldExpr): SwitchCaseMatch {
    const scalar = staticFieldValue(condition)
    if (scalar != null) {
        return compareStaticFieldValues(selector, scalar)
    }
    if (selector == null || condition.kind !== 'cell_literal' || condition.elements.length === 0) {
        return 'unknown'
    }
    let unknown = false
    for (const element of condition.elements) {
        const match = compareStaticFieldValues(selector, staticFieldValue(element))
        if (match === 'match') {
            return 'match'
        }
        unknown ||= match === 'unknown'
    }
    return unknown ? 'unknown' : 'miss'
}

export interface FieldBlockExitFacts {
    readonly canFallThrough: boolean
    readonly allPathsThrow: boolean
    readonly hasNormalReturn: boolean
    readonly hasBreak: boolean
    readonly hasContinue: boolean
    readonly mayThrow: boolean
}

/** One block's value environments, kept separate by control-flow destination. */
export interface FieldBlockOutcome<TEnv> {
    readonly env: TEnv
    readonly canFallThrough: boolean
    readonly allPathsThrow: boolean
    readonly hasNormalReturn: boolean
    readonly returnEnvs: readonly TEnv[]
    readonly breakEnvs: readonly TEnv[]
    readonly continueEnvs: readonly TEnv[]
    readonly throwEnvs: readonly TEnv[]
}

/** Mutable destination collections produced while executing a block or loop body. */
export interface FieldBlockExecutionResult<TEnv> extends FieldBlockOutcome<TEnv> {
    readonly returnEnvs: TEnv[]
    readonly breakEnvs: TEnv[]
    readonly continueEnvs: TEnv[]
    readonly throwEnvs: TEnv[]
}

/** Visits direct children in source order until one matches. */
export function someFieldExprChild (
    expr: FieldExpr,
    predicate: (child: FieldExpr, evaluation: FieldExprEvaluation) => boolean
): boolean {
    switch (expr.kind) {
        case 'call':
            return expr.args.some(arg => predicate(arg, 'eager'))
        case 'name_value_arg':
            return predicate(expr.valueExpr, 'eager')
        case 'dynamic_field':
            return predicate(expr.base, 'eager') || predicate(expr.keyExpr, 'eager')
        case 'indexed_access':
            if (predicate(expr.base, 'eager') || expr.indexExprs.some(index => predicate(index, 'eager'))) {
                return true
            }
            return expr.trailingSegments.some(segment => {
                if (segment.kind === 'dynamic') {
                    return predicate(segment.keyExpr, 'eager')
                }
                if (segment.kind === 'index') {
                    return segment.indexExprs.some(index => predicate(index, 'eager'))
                }
                return false
            })
        case 'struct_literal':
            for (const operand of expr.operands) {
                if (predicate(operand.keyExpr, 'eager')) {
                    return true
                }
                if (operand.valueExpr != null && predicate(operand.valueExpr, 'eager')) {
                    return true
                }
            }
            return false
        case 'struct_conversion':
            return predicate(expr.valueExpr, 'eager')
        case 'isfield':
        case 'rmfield':
            return predicate(expr.base, 'eager') ||
                (expr.dynamicKey != null && predicate(expr.dynamicKey, 'eager'))
        case 'fieldnames':
            return predicate(expr.base, 'eager')
        case 'setfield':
        case 'getfield':
        case 'orderfields':
            return expr.allArgs.some(arg => predicate(arg, 'eager'))
        case 'cell_literal':
            return expr.elements.some(element => predicate(element, 'eager'))
        case 'anonymous_func':
            return predicate(expr.bodyExpr, 'deferred')
        case 'short_circuit':
            return expr.operands.some(operand => predicate(operand, 'eager'))
        case 'unary_not':
            return predicate(expr.operand, 'eager')
        case 'composite':
            return expr.subExprs.some(sub => predicate(sub, 'eager'))
        default:
            return false
    }
}

/**
 * Shared logical expression evaluator owning short-circuit operand reachability,
 * possible truth outcomes, conditional single `&`/`|` semantics, and unary negation.
 */
export function evaluateLogicalExpr (
    expr: FieldExpr,
    conditional: boolean,
    evaluateOther: (expr: FieldExpr, conditional: boolean) => LogicalOutcome,
    onUnaryNot?: (expr: Extract<FieldExpr, { kind: 'unary_not' }>, conditional: boolean) => void
): LogicalOutcome {
    if (expr.kind === 'literal') {
        if (expr.logicalValue === true) {
            return TRUE_LOGICAL_OUTCOME
        }
        if (expr.logicalValue === false) {
            return FALSE_LOGICAL_OUTCOME
        }
        if (
            expr.handleName == null &&
            expr.numericValue != null &&
            !Number.isNaN(expr.numericValue) &&
            (expr.numericText == null || !/[ij]$/i.test(expr.numericText.trim()))
        ) {
            return expr.numericValue === 0 ? FALSE_LOGICAL_OUTCOME : TRUE_LOGICAL_OUTCOME
        }
        return evaluateOther(expr, conditional)
    }
    if (expr.kind === 'unary_not') {
        const inner = evaluateLogicalExpr(expr.operand, conditional, evaluateOther, onUnaryNot)
        if (!alwaysThrowsOutcome(inner)) {
            onUnaryNot?.(expr, conditional)
        }
        return {
            canBeTrue: inner.canBeFalse,
            canBeFalse: inner.canBeTrue,
            canThrow: inner.canThrow
        }
    }
    if (expr.kind === 'short_circuit') {
        if (expr.operator === '&&' || expr.operator === '||' || expr.evaluationContext === 'conditional') {
            const isAnd = expr.operator === '&&' || expr.operator === '&'
            let canBeTrue = false
            let canBeFalse = false
            let canThrow = false
            let bypassedBefore = false
            for (let i = 0; i < expr.operands.length; i++) {
                const operand = expr.operands[i]
                const outcome = evaluateLogicalExpr(operand, conditional || bypassedBefore, evaluateOther, onUnaryNot)
                canThrow ||= outcome.canThrow
                if (isAnd) {
                    if (outcome.canBeFalse) {
                        canBeFalse = true
                        bypassedBefore = true
                    }
                    if (outcome.canThrow) {
                        bypassedBefore = true
                    }
                    if (!outcome.canBeTrue) {
                        break
                    }
                    if (i === expr.operands.length - 1) {
                        canBeTrue = true
                    }
                } else {
                    if (outcome.canBeTrue) {
                        canBeTrue = true
                        bypassedBefore = true
                    }
                    if (outcome.canThrow) {
                        bypassedBefore = true
                    }
                    if (!outcome.canBeFalse) {
                        break
                    }
                    if (i === expr.operands.length - 1) {
                        canBeFalse = true
                    }
                }
            }
            return { canBeTrue, canBeFalse, canThrow }
        }
        let canThrow = false
        for (const operand of expr.operands) {
            const outcome = evaluateLogicalExpr(operand, conditional, evaluateOther, onUnaryNot)
            canThrow ||= outcome.canThrow
            if (alwaysThrowsOutcome(outcome)) {
                return ALWAYS_THROW_OUTCOME
            }
        }
        return { canBeTrue: true, canBeFalse: true, canThrow }
    }
    return evaluateOther(expr, conditional)
}

/** Static expression outcome analyzer for throw summaries and persistent-guard interruption checks. */
export function analyzeExprLogicalOutcome (
    expr: FieldExpr,
    isDirectThrow: (expr: FieldExpr) => boolean
): LogicalOutcome {
    return evaluateLogicalExpr(expr, false, other => {
        if (other.kind === 'anonymous_func') {
            return UNKNOWN_LOGICAL_OUTCOME
        }
        let canThrow = false
        let stoppedByThrow = false
        someFieldExprChild(other, (child, evaluation) => {
            if (evaluation === 'deferred') {
                return false
            }
            const childOutcome = analyzeExprLogicalOutcome(child, isDirectThrow)
            canThrow ||= childOutcome.canThrow
            if (alwaysThrowsOutcome(childOutcome)) {
                stoppedByThrow = true
                return true
            }
            return false
        })
        if (stoppedByThrow) {
            return ALWAYS_THROW_OUTCOME
        }
        if (isDirectThrow(other)) {
            return ALWAYS_THROW_OUTCOME
        }
        return { canBeTrue: true, canBeFalse: true, canThrow }
    })
}

/** Visits assignment-target expressions in their evaluation order until one matches. */
export function someAssignmentTargetExpr (
    target: AssignLhsTarget,
    predicate: (expr: FieldExpr) => boolean
): boolean {
    if (target.kind === 'dynamic_field') {
        return predicate(target.keyExpr) || (target.trailingExprs ?? []).some(predicate)
    }
    return target.kind === 'indexed' && target.indexExprs.some(predicate)
}

export interface FieldStmtVisitor {
    readonly onExpr: (expr: FieldExpr) => boolean
    readonly onTarget?: (target: AssignLhsTarget) => boolean
    readonly onBlock: (stmts: readonly FieldStmt[]) => boolean
    readonly includeStructMergeFallback: boolean
}

/** Visits direct expressions, assignment targets, and child blocks of a statement until one matches. */
export function someFieldStmtChild (stmt: FieldStmt, visitor: FieldStmtVisitor): boolean {
    const visitTarget = visitor.onTarget ?? (target => someAssignmentTargetExpr(target, visitor.onExpr))
    switch (stmt.kind) {
        case 'assign':
            return visitTarget(stmt.lhs) || visitor.onExpr(stmt.rhs)
        case 'multi_assign':
            return stmt.targets.some(visitTarget) || visitor.onExpr(stmt.rhs)
        case 'expr':
            return visitor.onExpr(stmt.expr)
        case 'branch':
            return (stmt.switchExpr != null && visitor.onExpr(stmt.switchExpr)) ||
                stmt.branches.some(branch =>
                    (branch.condExpr != null && visitor.onExpr(branch.condExpr)) ||
                    visitor.onBlock(branch.body)
                )
        case 'loop':
            return (stmt.iterOrCondExpr != null && visitor.onExpr(stmt.iterOrCondExpr)) ||
                visitor.onBlock(stmt.body)
        case 'try_catch':
            return visitor.onBlock(stmt.tryBody) || visitor.onBlock(stmt.catchBody)
        case 'struct_merge':
            return visitor.onExpr(stmt.srcExpr) ||
                (visitor.includeStructMergeFallback && visitor.onBlock(stmt.fallbackStmts))
        default:
            return false
    }
}

export interface OrderedBranchFacts extends FieldBlockExitFacts {}

export interface OrderedBranchAnalysis {
    readonly conditionThrew: boolean
    readonly anyConditionCanThrow: boolean
    readonly fellThroughWithoutBody: boolean
    readonly exit: OrderedBranchFacts
}

/** Evaluates ordered branch tests and derives their exits without losing earlier completed arms. */
export function analyzeOrderedBranches<TContext, TOutcome> (
    statement: Extract<FieldStmt, { kind: 'branch' }>,
    beginBranch: (branchIndex: number, conditionConditional: boolean) => TContext,
    evaluateCondition: (
        condition: FieldExpr,
        context: TContext,
        branchIndex: number,
        conditionConditional: boolean
    ) => LogicalOutcome,
    evaluateBody: (
        body: readonly FieldStmt[],
        context: TContext,
        branchIndex: number,
        bodyConditional: boolean
    ) => TOutcome,
    facts: (outcome: TOutcome) => OrderedBranchFacts,
    switchSelector?: FieldStaticValue | null
): OrderedBranchAnalysis {
    let conditionThrew = false
    let anyConditionCanThrow = false
    let canReachNextArm = true
    let anyPriorBranchEntered = false
    let bodyCount = 0
    let canFallThrough = false
    let allBodiesThrow = true
    let hasNormalReturn = false
    let hasBreak = false
    let hasContinue = false
    let bodyMayThrow = false

    for (let branchIndex = 0; branchIndex < statement.branches.length; branchIndex++) {
        if (!canReachNextArm) {
            break
        }
        const branch = statement.branches[branchIndex]
        const conditionConditional = anyPriorBranchEntered
        const context = beginBranch(branchIndex, conditionConditional)
        const isElseOrOtherwise =
            statement.hasElseOrOtherwise && branchIndex === statement.branches.length - 1
        let canEnterBody = true
        let canContinueAfterCondition = !isElseOrOtherwise

        if (branch.condExpr != null) {
            const outcome = evaluateCondition(branch.condExpr, context, branchIndex, conditionConditional)
            anyConditionCanThrow ||= outcome.canThrow
            if (alwaysThrowsOutcome(outcome)) {
                conditionThrew = true
                canReachNextArm = false
                break
            }
            if (statement.branchKind === 'if') {
                canEnterBody = outcome.canBeTrue
                canContinueAfterCondition = outcome.canBeFalse
            } else {
                const match = compareStaticSwitchCase(switchSelector ?? null, branch.condExpr)
                canEnterBody = match !== 'miss'
                canContinueAfterCondition = match !== 'match'
            }
        }

        if (canEnterBody) {
            const bodyConditional = anyPriorBranchEntered || canContinueAfterCondition
            const fact = facts(evaluateBody(branch.body, context, branchIndex, bodyConditional))
            bodyCount++
            const armStrictlyThrows =
                fact.allPathsThrow && !fact.canFallThrough && !fact.hasNormalReturn && !fact.hasBreak && !fact.hasContinue
            canFallThrough ||= fact.canFallThrough
            allBodiesThrow &&= armStrictlyThrows
            hasNormalReturn ||= fact.hasNormalReturn
            hasBreak ||= fact.hasBreak
            hasContinue ||= fact.hasContinue
            bodyMayThrow ||= fact.mayThrow
            if (!armStrictlyThrows) {
                anyPriorBranchEntered = true
            }
        }

        canReachNextArm = canContinueAfterCondition
    }

    const fellThroughWithoutBody = canReachNextArm
    canFallThrough ||= fellThroughWithoutBody
    const allPathsThrow =
        !fellThroughWithoutBody &&
        (conditionThrew || anyConditionCanThrow || bodyCount > 0) &&
        allBodiesThrow

    return {
        conditionThrew,
        anyConditionCanThrow,
        fellThroughWithoutBody,
        exit: {
            canFallThrough,
            allPathsThrow,
            hasNormalReturn,
            hasBreak,
            hasContinue,
            mayThrow: anyConditionCanThrow || bodyMayThrow
        }
    }
}
