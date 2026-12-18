// Copyright 2026 The MathWorks, Inc.

import type { AssignLhsTarget, FieldExpr, FieldStmt } from './FieldPathExtractor'

export type FieldExprEvaluation = 'eager' | 'conditional' | 'deferred'
export type FieldExprTraversal = 'evaluation' | 'exhaustive'

/** Visits direct children in source order until one matches, optionally ignoring short-circuit reachability. */
export function someFieldExprChild (
    expr: FieldExpr,
    predicate: (child: FieldExpr, evaluation: FieldExprEvaluation) => boolean,
    traversal: FieldExprTraversal = 'evaluation'
): boolean {
    switch (expr.kind) {
        case 'call':
            return expr.args.some(arg => predicate(arg, 'eager'))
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
        case 'short_circuit': {
            let evaluation: FieldExprEvaluation = 'eager'
            for (const operand of expr.operands) {
                if (predicate(operand, evaluation)) {
                    return true
                }
                if (traversal === 'exhaustive') {
                    continue
                }
                if (expr.operator === '&' || expr.operator === '|') {
                    evaluation = 'eager'
                } else if (operand.kind === 'literal' && operand.logicalValue != null) {
                    const evaluateNext = expr.operator === '&&' ? operand.logicalValue : !operand.logicalValue
                    if (!evaluateNext) {
                        return false
                    }
                } else {
                    evaluation = 'conditional'
                }
            }
            return false
        }
        case 'unary_not':
            return predicate(expr.operand, 'eager')
        case 'composite':
            return expr.subExprs.some(sub => predicate(sub, 'eager'))
        default:
            return false
    }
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

export interface OrderedBranchFacts {
    readonly canFallThrough: boolean
    readonly allPathsThrow: boolean
    readonly hasNormalReturn: boolean
    readonly hasBreakOrContinue: boolean
}

export interface OrderedBranchAnalysis<TOutcome> {
    readonly bodyOutcomes: readonly TOutcome[]
    readonly conditionThrew: boolean
    readonly exit: OrderedBranchFacts
}

/** Evaluates ordered branch tests and derives their exits without losing earlier completed arms. */
export function analyzeOrderedBranches<TContext, TOutcome> (
    statement: Extract<FieldStmt, { kind: 'branch' }>,
    beginBranch: (branchIndex: number) => TContext,
    evaluateCondition: (condition: FieldExpr, context: TContext, branchIndex: number) => boolean,
    evaluateBody: (body: readonly FieldStmt[], context: TContext, branchIndex: number) => TOutcome,
    facts: (outcome: TOutcome) => OrderedBranchFacts
): OrderedBranchAnalysis<TOutcome> {
    const bodyOutcomes: TOutcome[] = []
    let conditionThrew = false
    for (let branchIndex = 0; branchIndex < statement.branches.length; branchIndex++) {
        const branch = statement.branches[branchIndex]
        const context = beginBranch(branchIndex)
        if (branch.condExpr != null && evaluateCondition(branch.condExpr, context, branchIndex)) {
            conditionThrew = true
            break
        }
        bodyOutcomes.push(evaluateBody(branch.body, context, branchIndex))
    }

    const bodyFacts = bodyOutcomes.map(facts)
    const hasNormalReturn = bodyFacts.some(fact => fact.hasNormalReturn)
    const hasBreakOrContinue = bodyFacts.some(fact => fact.hasBreakOrContinue)
    const canFallThrough = bodyFacts.some(fact => fact.canFallThrough) || (!statement.hasElseOrOtherwise && !conditionThrew)
    const allPathsThrow =
        (statement.hasElseOrOtherwise || conditionThrew) &&
        (conditionThrew || bodyFacts.length > 0) &&
        bodyFacts.every(fact => fact.allPathsThrow && !fact.canFallThrough && !fact.hasNormalReturn && !fact.hasBreakOrContinue)
    return {
        bodyOutcomes,
        conditionThrew,
        exit: { canFallThrough, allPathsThrow, hasNormalReturn, hasBreakOrContinue }
    }
}
