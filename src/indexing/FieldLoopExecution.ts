// Copyright 2026 The MathWorks, Inc.

import {
    FieldExpr,
    FieldStmt,
    KeyLiteralItem,
    parseStaticRowStringArrayLiterals
} from './FieldPathExtractor'
import {
    alwaysThrowsOutcome,
    FieldBlockExecutionResult,
    LogicalOutcome,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'

export type ForLoopIterationCount =
    | { readonly kind: 'exact', readonly value: number }
    | { readonly kind: 'unknown' }

export interface ForLoopIterationFacts {
    readonly staticKeys: readonly KeyLiteralItem[] | null
    readonly count: ForLoopIterationCount
}

export type ForLoopHeaderOutcome<TValue> =
    | { readonly kind: 'always_throws' }
    | { readonly kind: 'known_empty', readonly canThrow: boolean }
    | { readonly kind: 'exact', readonly count: number, readonly canThrow: boolean, readonly scalarValue?: TValue }
    | { readonly kind: 'unknown', readonly canThrow: boolean }

/** Derives static serial `for`-loop iteration facts once for both throw summaries and execution. */
export function analyzeForLoopIteration (
    statement: Extract<FieldStmt, { kind: 'loop' }>,
    resolveKeyListVar?: (varName: string) => readonly KeyLiteralItem[] | null,
    isScalarStructExpr?: (expr: FieldExpr) => boolean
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
    } else if (isScalarStructExpr?.(expr) === true) {
        count = { kind: 'exact', value: 1 }
    }
    return { staticKeys, count }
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

export interface LoopExecutionOps<TEnv, TValue = never> {
    readonly cloneEnv: (env: TEnv) => TEnv
    readonly joinEnvs: (envs: readonly TEnv[]) => TEnv
    readonly deleteVars: (env: TEnv, vars: readonly string[]) => void
    readonly clearLoopVar: (env: TEnv, loopVar: string) => void
    readonly bindLoopVar: (env: TEnv, loopVar: string, value: TValue) => void
    readonly evaluateForHeader: (
        expr: FieldExpr,
        conditional: boolean,
        env: TEnv,
        facts: ForLoopIterationFacts
    ) => ForLoopHeaderOutcome<TValue>
    readonly evaluateControlExpr: (expr: FieldExpr, conditional: boolean, env: TEnv) => LogicalOutcome
    readonly execBody: (
        body: readonly FieldStmt[],
        env: TEnv,
        conditional: boolean,
        captureThrowPoints: boolean
    ) => FieldBlockExecutionResult<TEnv>
    readonly hasEnvChanged: (prev: TEnv, next: TEnv) => { readonly changed: boolean, readonly hitDepthCap: boolean }
    readonly onUnrollBudgetExceeded: (preLoopEnv: TEnv, exitEnv: TEnv) => void
    readonly onNonConverged: (preLoopEnv: TEnv, exitEnv: TEnv) => void
    readonly withUnspecializedLoopVars: <R>(fn: () => R) => R
}

export interface ExecuteFieldLoopParams<TEnv, TValue = never> {
    readonly statement: Extract<FieldStmt, { kind: 'loop' }>
    readonly entryEnv: TEnv
    readonly incomingConditional: boolean
    readonly captureThrowPoints: boolean
    readonly unroll: LoopUnrollConfig
    readonly budgets: LoopBudgetConfig
    readonly ops: LoopExecutionOps<TEnv, TValue>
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

function formZeroVisitExit<TEnv, TValue> (
    postHeaderEnv: TEnv,
    statement: Extract<FieldStmt, { kind: 'loop' }>,
    ops: Pick<LoopExecutionOps<TEnv, TValue>, 'cloneEnv' | 'clearLoopVar'>
): TEnv {
    const exitEnv = ops.cloneEnv(postHeaderEnv)
    if (statement.loopKind === 'for' && statement.isParfor !== true && statement.loopVar != null) {
        ops.clearLoopVar(exitEnv, statement.loopVar)
    }
    return exitEnv
}

interface ExactForLoopParams<TEnv, TValue> {
    readonly statement: Extract<FieldStmt, { kind: 'loop' }>
    readonly loopVar: string
    readonly entryEnv: TEnv
    readonly incomingConditional: boolean
    readonly captureThrowPoints: boolean
    readonly exactCount: number
    readonly scalarValue?: TValue
    readonly unroll: LoopUnrollConfig
    readonly ops: LoopExecutionOps<TEnv, TValue>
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
function executeExactForLoop<TEnv, TValue> (params: ExactForLoopParams<TEnv, TValue>): ExactForLoopOutcome<TEnv> {
    const { statement, loopVar, entryEnv, incomingConditional, captureThrowPoints, exactCount, scalarValue, unroll, ops, throwEnvs } = params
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
        if (scalarValue !== undefined) {
            ops.bindLoopVar(bodyStart, loopVar, scalarValue)
        } else {
            ops.deleteVars(bodyStart, [loopVar])
        }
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
export function executeFieldLoop<TEnv, TValue = never> (params: ExecuteFieldLoopParams<TEnv, TValue>): LoopExecutionResult<TEnv> {
    const { statement, entryEnv, incomingConditional, captureThrowPoints, unroll, budgets, ops } = params
    const throwEnvs: TEnv[] = []
    const returnEnvs: TEnv[] = []

    const isWhile = statement.loopKind === 'while'
    const isSerialFor = statement.loopKind === 'for' && statement.isParfor !== true
    const afterHeaderEnv = ops.cloneEnv(entryEnv)
    let exactCount: number | null = null
    let scalarValue: TValue | undefined

    if (isSerialFor) {
        let headerResult: ForLoopHeaderOutcome<TValue>
        if (statement.iterOrCondExpr != null) {
            headerResult = ops.evaluateForHeader(statement.iterOrCondExpr, incomingConditional, afterHeaderEnv, unroll.facts)
        } else if (unroll.facts.count.kind === 'exact') {
            headerResult = unroll.facts.count.value === 0
                ? { kind: 'known_empty', canThrow: false }
                : { kind: 'exact', count: unroll.facts.count.value, canThrow: false }
        } else {
            headerResult = { kind: 'unknown', canThrow: false }
        }

        if (headerResult.kind === 'always_throws') {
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
        if (captureThrowPoints && headerResult.canThrow) {
            throwEnvs.push(ops.cloneEnv(afterHeaderEnv))
        }
        if (headerResult.kind === 'known_empty') {
            return {
                env: formZeroVisitExit(afterHeaderEnv, statement, ops),
                canFallThrough: true,
                hasNormalReturn: false,
                allPathsThrow: false,
                returnEnvs,
                throwEnvs
            }
        }
        if (headerResult.kind === 'exact') {
            exactCount = headerResult.count
            scalarValue = headerResult.scalarValue
        }
    } else {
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
        if (isWhile && !headerOutcome.canBeFalse) {
            exactCount = null
        }
        // parfor loops preserve conservative unknown iteration counts
        if (!isWhile && unroll.facts.count.kind === 'exact') {
            exactCount = unroll.facts.count.value
        }
        // keep while entry truthiness available below
        if (isWhile) {
            return executeWhileLoop(statement, afterHeaderEnv, incomingConditional, captureThrowPoints, headerOutcome, unroll, budgets, ops, throwEnvs, returnEnvs)
        }
    }

    let curEnv = afterHeaderEnv
    let effConditional = incomingConditional
    let sawNormalReturn = false
    let unrollBudgetExceeded = false
    const preSeededBreakEnvs: TEnv[] = []

    if (exactCount === 0) {
        return {
            env: formZeroVisitExit(afterHeaderEnv, statement, ops),
            canFallThrough: true,
            hasNormalReturn: false,
            allPathsThrow: false,
            returnEnvs,
            throwEnvs
        }
    }
    let remainingExactCount = exactCount
    if (exactCount != null && exactCount > 0 && statement.loopVar != null) {
        const exactExecution = executeExactForLoop({
            statement,
            loopVar: statement.loopVar,
            entryEnv: curEnv,
            incomingConditional: effConditional,
            captureThrowPoints,
            exactCount,
            scalarValue,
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

    const certainEntry = remainingExactCount != null && remainingExactCount > 0

    const maxIters = (unrollBudgetExceeded || !budgets.canContinueLoopIter()) ? 1 : budgets.maxIterations
    const preLoopEnv = ops.cloneEnv(curEnv)
    const loopBreakEnvs: TEnv[] = [...preSeededBreakEnvs]
    const loopExitCandidates: TEnv[] = certainEntry ? [] : [formZeroVisitExit(preLoopEnv, statement, ops)]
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
                if (scalarValue !== undefined) {
                    ops.bindLoopVar(bodyStart, statement.loopVar, scalarValue)
                } else {
                    ops.deleteVars(bodyStart, [statement.loopVar])
                }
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

            if (remainingExactCount === 1) {
                loopExitCandidates.push(...backEdges)
                loopConverged = true
                break
            }

            for (const edge of backEdges) {
                loopExitCandidates.push(edge)
            }
            const nextBackEdgeState = ops.joinEnvs(backEdges)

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

function executeWhileLoop<TEnv, TValue> (
    statement: Extract<FieldStmt, { kind: 'loop' }>,
    afterHeaderEnv: TEnv,
    incomingConditional: boolean,
    captureThrowPoints: boolean,
    headerOutcome: LogicalOutcome,
    unroll: LoopUnrollConfig,
    budgets: LoopBudgetConfig,
    ops: LoopExecutionOps<TEnv, TValue>,
    throwEnvs: TEnv[],
    returnEnvs: TEnv[]
): LoopExecutionResult<TEnv> {
    const certainEntry = !headerOutcome.canBeFalse
    const maxIters = !budgets.canContinueLoopIter() ? 1 : budgets.maxIterations
    const preLoopEnv = ops.cloneEnv(afterHeaderEnv)
    const loopBreakEnvs: TEnv[] = []
    const loopExitCandidates: TEnv[] = certainEntry ? [] : [ops.cloneEnv(preLoopEnv)]
    let loopConverged = false
    let loopHadNormalReturn = false
    let stoppedByThrow = false
    let stoppedByReturn = false
    let bodyEntry = ops.cloneEnv(preLoopEnv)
    let subsequentEntry: TEnv | null = null

    ops.withUnspecializedLoopVars(() => {
        for (let lIter = 0; lIter < maxIters; lIter++) {
            budgets.consumeLoopIter()
            const bodyConditional = (certainEntry && lIter === 0) ? incomingConditional : true
            const bodyStart = ops.cloneEnv(bodyEntry)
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

            let nextEntry: TEnv
            let prevComparableEntry: TEnv
            if (certainEntry) {
                if (subsequentEntry == null) {
                    nextEntry = retestEnv
                    prevComparableEntry = preLoopEnv
                } else {
                    nextEntry = ops.joinEnvs([subsequentEntry, retestEnv])
                    prevComparableEntry = subsequentEntry
                }
                subsequentEntry = nextEntry
            } else {
                nextEntry = ops.joinEnvs([preLoopEnv, retestEnv])
                prevComparableEntry = bodyEntry
            }

            if (!budgets.canContinueLoopIter()) {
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

    if (outcome.canFallThrough && !loopConverged) {
        ops.onNonConverged(preLoopEnv, outcome.env)
    }

    return outcome
}
