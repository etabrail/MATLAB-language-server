// Copyright 2026 The MathWorks, Inc.

import {
    FieldExpr,
    FieldStmt,
    KeyLiteralItem,
    parseStaticRowStringArrayLiterals
} from './FieldPathExtractor'
import {
    alwaysThrowsOutcome,
    FieldBlockOutcome,
    LogicalOutcome,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'

export type ForLoopIterationCount =
    | { readonly kind: 'exact', readonly value: number }
    | { readonly kind: 'positive' }
    | { readonly kind: 'unknown' }

export interface ForLoopIterationFacts {
    readonly staticKeys: readonly KeyLiteralItem[] | null
    readonly count: ForLoopIterationCount
}

/** Derives static serial `for`-loop iteration facts once for both throw summaries and execution. */
export function analyzeForLoopIteration (
    statement: Extract<FieldStmt, { kind: 'loop' }>,
    resolveKeyListVar?: (varName: string) => readonly KeyLiteralItem[] | null
): ForLoopIterationFacts {
    if (statement.loopKind !== 'for' || statement.isParfor === true || statement.iterOrCondExpr == null) {
        return { staticKeys: null, count: { kind: 'unknown' } }
    }
    const expr = statement.iterOrCondExpr
    let staticKeys = parseStaticRowStringArrayLiterals(expr)
    if (staticKeys == null && expr.kind === 'var' && resolveKeyListVar != null) {
        staticKeys = resolveKeyListVar(expr.name)
    }
    let count: ForLoopIterationCount = { kind: 'unknown' }
    if (staticKeys != null) {
        count = { kind: 'exact', value: staticKeys.length }
    } else if (expr.kind === 'literal' && expr.scalarType === 'numeric_or_logical') {
        count = { kind: 'exact', value: 1 }
    } else if (expr.kind === 'literal' && expr.scalarType === 'string' && expr.stringValue != null) {
        count = { kind: 'exact', value: expr.quoteStyle === 'single' ? expr.stringValue.length : 1 }
    } else if (expr.kind === 'composite' && expr.integerRange != null) {
        const { start, step, end } = expr.integerRange
        const value = step > 0
            ? end < start ? 0 : Math.floor((end - start) / step) + 1
            : end > start ? 0 : Math.floor((start - end) / -step) + 1
        count = { kind: 'exact', value }
    } else if (expr.kind === 'cell_literal' && expr.dimensions != null) {
        count = { kind: 'exact', value: expr.dimensions.columns }
    } else if (expr.kind === 'composite' && expr.matrixShape != null) {
        count = { kind: 'exact', value: expr.matrixShape.columns }
    } else if (expr.kind === 'composite' && expr.subExprs.length === 0 && expr.rawText.startsWith('[') && expr.rawText.endsWith(']')) {
        count = { kind: 'exact', value: 0 }
    }
    return { staticKeys, count }
}

export interface LoopBodyResult<TEnv> extends FieldBlockOutcome<TEnv> {
    readonly returnEnvs: TEnv[]
    readonly breakEnvs: TEnv[]
    readonly continueEnvs: TEnv[]
    readonly throwEnvs: TEnv[]
}

export interface LoopExecutionResult<TEnv> {
    readonly env: TEnv
    readonly canFallThrough: boolean
    readonly hasNormalReturn: boolean
    readonly allPathsThrow: boolean
    readonly returnEnvs: TEnv[]
    readonly throwEnvs: TEnv[]
}

export interface LoopKeySubstitution {
    readonly keys: readonly KeyLiteralItem[]
    readonly safeAliasVars: readonly string[]
    /** Scoped substitution of loop key (and safe alias) for one unrolled iteration. */
    readonly withKeySubst: <R>(keyItem: KeyLiteralItem, fn: () => R) => R
}

export interface LoopUnrollConfig {
    readonly facts: ForLoopIterationFacts
    readonly keySubstitution: LoopKeySubstitution | null
    readonly canConsumeUnrollStep: () => boolean
    readonly consumeUnrollStep: () => void
}

export interface LoopBudgetConfig {
    readonly canContinueLoopIter: () => boolean
    readonly consumeLoopIter: () => void
    readonly maxIterations: number
}

export interface LoopExecutionOps<TEnv> {
    readonly cloneEnv: (env: TEnv) => TEnv
    readonly joinEnvs: (envs: readonly TEnv[]) => TEnv
    readonly deleteVars: (env: TEnv, vars: readonly string[]) => void
    readonly evaluateControlExpr: (expr: FieldExpr, conditional: boolean, env: TEnv) => LogicalOutcome
    readonly execBody: (
        body: readonly FieldStmt[],
        env: TEnv,
        conditional: boolean,
        captureThrowPoints: boolean
    ) => LoopBodyResult<TEnv>
    readonly hasEnvChanged: (prev: TEnv, next: TEnv) => { readonly changed: boolean, readonly hitDepthCap: boolean }
    readonly onUnrollBudgetExceeded: (preLoopEnv: TEnv, exitEnv: TEnv) => void
    readonly onNonConverged: (preLoopEnv: TEnv, exitEnv: TEnv) => void
    readonly withUnspecializedLoopVars: <R>(fn: () => R) => R
}

export interface ExecuteFieldLoopParams<TEnv> {
    readonly statement: Extract<FieldStmt, { kind: 'loop' }>
    readonly entryEnv: TEnv
    readonly incomingConditional: boolean
    readonly captureThrowPoints: boolean
    readonly unroll: LoopUnrollConfig
    readonly budgets: LoopBudgetConfig
    readonly ops: LoopExecutionOps<TEnv>
}

function finalizeLoopOutcome<TEnv> (
    fallbackEnv: TEnv,
    exitEnvs: readonly TEnv[],
    hasNormalReturn: boolean,
    stoppedByThrow: boolean,
    stoppedByReturn: boolean,
    returnEnvs: TEnv[],
    throwEnvs: TEnv[],
    joinEnvs: (envs: readonly TEnv[]) => TEnv
): LoopExecutionResult<TEnv> {
    if (exitEnvs.length === 0) {
        return {
            env: fallbackEnv,
            canFallThrough: false,
            hasNormalReturn: hasNormalReturn || stoppedByReturn,
            allPathsThrow: !hasNormalReturn && !stoppedByReturn && stoppedByThrow,
            returnEnvs,
            throwEnvs
        }
    }
    return {
        env: joinEnvs(exitEnvs),
        canFallThrough: true,
        hasNormalReturn,
        allPathsThrow: false,
        returnEnvs,
        throwEnvs
    }
}

interface ExactForLoopParams<TEnv> {
    readonly statement: Extract<FieldStmt, { kind: 'loop' }>
    readonly loopVar: string
    readonly entryEnv: TEnv
    readonly incomingConditional: boolean
    readonly captureThrowPoints: boolean
    readonly exactCount: number
    readonly unroll: LoopUnrollConfig
    readonly ops: LoopExecutionOps<TEnv>
    readonly throwEnvs: TEnv[]
}

interface ExactForLoopFallback<TEnv> {
    readonly entryEnv: TEnv
    readonly remainingCount: number
    readonly breakEnvs: readonly TEnv[]
    readonly hadNormalReturn: boolean
    readonly returnEnvs: TEnv[]
    readonly conditional: boolean
}

type ExactForLoopOutcome<TEnv> =
    | { readonly kind: 'complete', readonly result: LoopExecutionResult<TEnv> }
    | { readonly kind: 'fallback', readonly fallback: ExactForLoopFallback<TEnv> }

/** Executes an exact nonempty serial loop, returning one explicit state transition on budget exhaustion. */
function executeExactForLoop<TEnv> (params: ExactForLoopParams<TEnv>): ExactForLoopOutcome<TEnv> {
    const { statement, loopVar, entryEnv, incomingConditional, captureThrowPoints, exactCount, unroll, ops, throwEnvs } = params
    if (!unroll.canConsumeUnrollStep()) {
        return {
            kind: 'fallback',
            fallback: {
                entryEnv,
                remainingCount: exactCount,
                breakEnvs: [],
                hadNormalReturn: false,
                returnEnvs: [],
                conditional: incomingConditional
            }
        }
    }

    const keySubstitution = unroll.keySubstitution
    const temporaryAliasVars = keySubstitution?.safeAliasVars ?? []
    let iterEnv = ops.cloneEnv(entryEnv)
    let iterConditional = incomingConditional
    const breakEnvs: TEnv[] = []
    const returnEnvs: TEnv[] = []
    let hadNormalReturn = false
    let stoppedByThrow = false
    let stoppedByReturn = false
    let loopCanFallThrough = true
    let completedIterations = 0

    for (let kIdx = 0; kIdx < exactCount; kIdx++) {
        if (!unroll.canConsumeUnrollStep()) {
            return {
                kind: 'fallback',
                fallback: {
                    entryEnv: completedIterations > 0 ? iterEnv : ops.joinEnvs([entryEnv, iterEnv]),
                    remainingCount: exactCount - completedIterations,
                    breakEnvs,
                    hadNormalReturn,
                    returnEnvs,
                    conditional: iterConditional
                }
            }
        }
        unroll.consumeUnrollStep()
        const keyItem = keySubstitution?.keys[kIdx]
        const bodyStart = ops.cloneEnv(iterEnv)
        ops.deleteVars(bodyStart, [loopVar])
        ops.deleteVars(bodyStart, temporaryAliasVars)
        const iterRes = keySubstitution != null && keyItem != null
            ? keySubstitution.withKeySubst(keyItem, () =>
                ops.execBody(statement.body, bodyStart, iterConditional, captureThrowPoints)
            )
            : ops.execBody(statement.body, bodyStart, iterConditional, captureThrowPoints)
        completedIterations += 1
        throwEnvs.push(...iterRes.throwEnvs)
        returnEnvs.push(...iterRes.returnEnvs)
        breakEnvs.push(...iterRes.breakEnvs)
        if (iterRes.hasNormalReturn) {
            hadNormalReturn = true
            iterConditional = true
        }
        if (iterRes.breakEnvs.length > 0) {
            iterConditional = true
        }
        const nextIterEntries: TEnv[] = [...iterRes.continueEnvs]
        if (iterRes.canFallThrough) {
            nextIterEntries.push(iterRes.env)
        }
        if (nextIterEntries.length === 0) {
            loopCanFallThrough = false
            if (iterRes.breakEnvs.length === 0) {
                if (iterRes.allPathsThrow && !iterRes.hasNormalReturn) {
                    stoppedByThrow = true
                } else if (iterRes.hasNormalReturn) {
                    stoppedByReturn = true
                }
            }
            break
        }
        iterEnv = ops.joinEnvs(nextIterEntries)
    }

    const exitEnvs: TEnv[] = [...breakEnvs]
    if (loopCanFallThrough) {
        exitEnvs.push(iterEnv)
    }
    for (const exitEnv of exitEnvs) {
        ops.deleteVars(exitEnv, temporaryAliasVars)
    }
    return {
        kind: 'complete',
        result: finalizeLoopOutcome(
            entryEnv,
            exitEnvs,
            hadNormalReturn,
            stoppedByThrow,
            stoppedByReturn,
            returnEnvs,
            throwEnvs,
            ops.joinEnvs
        )
    }
}

/**
 * Executes one `for`, `parfor`, or `while` loop with shared entry, continuation,
 * back-edge re-testing, exit, convergence, and budget rules.
 */
export function executeFieldLoop<TEnv> (params: ExecuteFieldLoopParams<TEnv>): LoopExecutionResult<TEnv> {
    const { statement, entryEnv, incomingConditional, captureThrowPoints, unroll, budgets, ops } = params
    const throwEnvs: TEnv[] = []
    const returnEnvs: TEnv[] = []

    const afterHeaderEnv = ops.cloneEnv(entryEnv)
    const headerOutcome = statement.iterOrCondExpr != null
        ? ops.evaluateControlExpr(statement.iterOrCondExpr, incomingConditional, afterHeaderEnv)
        : UNKNOWN_LOGICAL_OUTCOME

    if (alwaysThrowsOutcome(headerOutcome)) {
        throwEnvs.push(ops.cloneEnv(afterHeaderEnv))
        return {
            env: afterHeaderEnv,
            canFallThrough: false,
            hasNormalReturn: false,
            allPathsThrow: true,
            returnEnvs,
            throwEnvs
        }
    }
    if (captureThrowPoints && headerOutcome.canThrow) {
        throwEnvs.push(ops.cloneEnv(afterHeaderEnv))
    }

    const isWhile = statement.loopKind === 'while'
    if (isWhile && !headerOutcome.canBeTrue) {
        return {
            env: afterHeaderEnv,
            canFallThrough: true,
            hasNormalReturn: false,
            allPathsThrow: false,
            returnEnvs,
            throwEnvs
        }
    }

    let curEnv = afterHeaderEnv
    let effConditional = incomingConditional
    let sawNormalReturn = false
    let unrollBudgetExceeded = false
    const preSeededBreakEnvs: TEnv[] = []

    const exactCount = !isWhile && unroll.facts.count.kind === 'exact' ? unroll.facts.count.value : null
    if (exactCount === 0) {
        if (statement.loopVar != null) {
            ops.deleteVars(afterHeaderEnv, [statement.loopVar])
        }
        return {
            env: afterHeaderEnv,
            canFallThrough: true,
            hasNormalReturn: false,
            allPathsThrow: false,
            returnEnvs,
            throwEnvs
        }
    }
    let remainingExactCount = exactCount
    if (!isWhile && exactCount != null && exactCount > 0 && statement.loopVar != null) {
        const exactExecution = executeExactForLoop({
            statement,
            loopVar: statement.loopVar,
            entryEnv: curEnv,
            incomingConditional: effConditional,
            captureThrowPoints,
            exactCount,
            unroll,
            ops,
            throwEnvs
        })
        if (exactExecution.kind === 'complete') {
            return exactExecution.result
        }
        const fallback = exactExecution.fallback
        unrollBudgetExceeded = true
        curEnv = fallback.entryEnv
        effConditional = fallback.conditional
        sawNormalReturn = fallback.hadNormalReturn
        returnEnvs.push(...fallback.returnEnvs)
        remainingExactCount = fallback.remainingCount
        preSeededBreakEnvs.push(...fallback.breakEnvs)
    }

    const certainEntry = isWhile
        ? !headerOutcome.canBeFalse
        : remainingExactCount != null
            ? remainingExactCount > 0
            : unroll.facts.count.kind === 'positive'

    const maxIters = (unrollBudgetExceeded || !budgets.canContinueLoopIter()) ? 1 : budgets.maxIterations
    const preLoopEnv = ops.cloneEnv(curEnv)
    const loopBreakEnvs: TEnv[] = [...preSeededBreakEnvs]
    const loopExitCandidates: TEnv[] = certainEntry ? [] : [ops.cloneEnv(preLoopEnv)]
    let loopConverged = false
    let loopHadNormalReturn = sawNormalReturn
    let stoppedByThrow = false
    let stoppedByReturn = false
    let bodyEntry = ops.cloneEnv(preLoopEnv)
    let subsequentEntry: TEnv | null = null

    ops.withUnspecializedLoopVars(() => {
        for (let lIter = 0; lIter < maxIters; lIter++) {
            budgets.consumeLoopIter()
            const bodyConditional = (certainEntry && lIter === 0) ? effConditional : true
            const bodyStart = ops.cloneEnv(bodyEntry)
            if (statement.loopVar != null) {
                ops.deleteVars(bodyStart, [statement.loopVar])
            }
            ops.deleteVars(bodyStart, unroll.keySubstitution?.safeAliasVars ?? [])
            const bodyRes = ops.execBody(statement.body, bodyStart, bodyConditional, captureThrowPoints)
            throwEnvs.push(...bodyRes.throwEnvs)
            returnEnvs.push(...bodyRes.returnEnvs)
            loopBreakEnvs.push(...bodyRes.breakEnvs)
            if (bodyRes.hasNormalReturn) {
                loopHadNormalReturn = true
            }

            const backEdges: TEnv[] = [...bodyRes.continueEnvs]
            if (bodyRes.canFallThrough) {
                backEdges.push(bodyRes.env)
            }
            if (backEdges.length === 0) {
                loopConverged = true
                if (certainEntry && lIter === 0 && loopBreakEnvs.length === 0) {
                    if (bodyRes.allPathsThrow && !bodyRes.hasNormalReturn) {
                        stoppedByThrow = true
                    } else if (bodyRes.hasNormalReturn) {
                        stoppedByReturn = true
                    }
                }
                break
            }

            if (!isWhile && remainingExactCount === 1) {
                loopExitCandidates.push(...backEdges)
                loopConverged = true
                break
            }

            let nextBackEdgeState: TEnv
            if (isWhile) {
                const retestEnv = ops.joinEnvs(backEdges)
                const retestConditional = bodyConditional || bodyRes.hasNormalReturn || bodyRes.breakEnvs.length > 0
                const retestOutcome = statement.iterOrCondExpr != null
                    ? ops.evaluateControlExpr(statement.iterOrCondExpr, retestConditional, retestEnv)
                    : UNKNOWN_LOGICAL_OUTCOME
                if (retestOutcome.canThrow && (captureThrowPoints || alwaysThrowsOutcome(retestOutcome))) {
                    throwEnvs.push(ops.cloneEnv(retestEnv))
                }
                if (retestOutcome.canBeFalse) {
                    loopExitCandidates.push(ops.cloneEnv(retestEnv))
                }
                if (!retestOutcome.canBeTrue) {
                    loopConverged = true
                    if (
                        certainEntry &&
                        lIter === 0 &&
                        loopExitCandidates.length === 0 &&
                        loopBreakEnvs.length === 0 &&
                        alwaysThrowsOutcome(retestOutcome) &&
                        !loopHadNormalReturn
                    ) {
                        stoppedByThrow = true
                    }
                    break
                }
                nextBackEdgeState = retestEnv
            } else {
                for (const edge of backEdges) {
                    loopExitCandidates.push(edge)
                }
                nextBackEdgeState = ops.joinEnvs(backEdges)
            }

            let nextEntry: TEnv
            let prevComparableEntry: TEnv
            if (certainEntry) {
                if (subsequentEntry == null) {
                    nextEntry = nextBackEdgeState
                    prevComparableEntry = preLoopEnv
                } else {
                    nextEntry = ops.joinEnvs([subsequentEntry, nextBackEdgeState])
                    prevComparableEntry = subsequentEntry
                }
                subsequentEntry = nextEntry
            } else {
                nextEntry = ops.joinEnvs([preLoopEnv, nextBackEdgeState])
                prevComparableEntry = bodyEntry
            }

            if (unrollBudgetExceeded || !budgets.canContinueLoopIter()) {
                bodyEntry = nextEntry
                break
            }

            const cmp = ops.hasEnvChanged(prevComparableEntry, nextEntry)
            bodyEntry = nextEntry
            if (!cmp.changed && !cmp.hitDepthCap) {
                loopConverged = true
                break
            }
        }
    })

    const allLoopExits = [...loopExitCandidates, ...loopBreakEnvs]
    const temporaryAliasVars = unroll.keySubstitution?.safeAliasVars ?? []
    for (const exitEnv of allLoopExits) {
        ops.deleteVars(exitEnv, temporaryAliasVars)
    }
    const outcome = finalizeLoopOutcome(
        preLoopEnv,
        allLoopExits,
        loopHadNormalReturn,
        stoppedByThrow,
        stoppedByReturn,
        returnEnvs,
        throwEnvs,
        ops.joinEnvs
    )

    if (outcome.canFallThrough) {
        if (unrollBudgetExceeded) {
            ops.onUnrollBudgetExceeded(preLoopEnv, outcome.env)
        }
        if (!loopConverged) {
            ops.onNonConverged(preLoopEnv, outcome.env)
        }
    }

    return outcome
}
