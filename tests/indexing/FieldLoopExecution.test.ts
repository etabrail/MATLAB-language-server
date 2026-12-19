// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { executeFieldLoop, isEmptyNumericLiteralExpr } from '../../src/indexing/FieldLoopExecution'
import { FieldStmt } from '../../src/indexing/FieldPathExtractor'

const range = {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 0 }
}

describe('FieldLoopExecution', () => {
    it('discards temporary aliases on exact and budget-fallback exits while retaining body assignments', () => {
        const statement: Extract<FieldStmt, { kind: 'loop' }> = {
            kind: 'loop',
            loopKind: 'for',
            loopVar: 'k',
            body: [],
            range
        }

        const execute = (exactBudget: number): Set<string> => {
            let unrollSteps = 0
            return executeFieldLoop<Set<string>, never>({
                statement,
                entryEnv: new Set(),
                incomingConditional: false,
                captureThrowPoints: false,
                unroll: {
                    facts: { staticKeys: null, count: { kind: 'exact', value: 2 } },
                    keySubstitution: {
                        keys: [{ key: 'a', range }, { key: 'b', range }],
                        safeAliasVars: ['alias'],
                        withKeySubst: (_key, fn) => fn()
                    },
                    canConsumeUnrollStep: () => unrollSteps < exactBudget,
                    consumeUnrollStep: () => {
                        unrollSteps += 1
                    }
                },
                budgets: {
                    canContinueLoopIter: () => true,
                    consumeLoopIter: () => {},
                    maxIterations: 4
                },
                ops: {
                    cloneEnv: env => new Set(env),
                    joinEnvs: envs => new Set(envs.flatMap(env => [...env])),
                    deleteVars: (env, vars) => {
                        for (const name of vars) env.delete(name)
                    },
                    clearLoopVar: (env, loopVar) => {
                        env.delete(loopVar)
                    },
                    bindEmptyLoopVar: (env, loopVar) => {
                        env.delete(loopVar)
                    },
                    bindUnmodeledLoopVar: (env, loopVar) => {
                        env.delete(loopVar)
                    },
                    bindLoopVar: (env, loopVar) => {
                        env.add(loopVar)
                    },
                    evaluateForHeader: () => assert.fail('No control expression is present'),
                    evaluateControlExpr: () => assert.fail('No control expression is present'),
                    execBody: (_body, env) => {
                        env.add('k')
                        env.add('alias')
                        return {
                            env,
                            canFallThrough: true,
                            allPathsThrow: false,
                            hasNormalReturn: false,
                            returnEnvs: [],
                            breakEnvs: [],
                            continueEnvs: [],
                            throwEnvs: []
                        }
                    },
                    hasEnvChanged: () => ({ changed: true, hitDepthCap: false }),
                    onUnrollBudgetExceeded: () => {},
                    onNonConverged: () => {},
                    withUnspecializedLoopVars: fn => fn()
                }
            }).env
        }

        assert.deepStrictEqual([...execute(2)].sort(), ['k'])
        assert.deepStrictEqual([...execute(1)].sort(), ['k'])
    })

    it('clears prebound loop variable on known-empty, possible-zero, and non-scalar body entry without adding a zero-visit exit after an exact prefix', () => {
        const makeStatement = (): Extract<FieldStmt, { kind: 'loop' }> => ({
            kind: 'loop',
            loopKind: 'for',
            loopVar: 'item',
            iterOrCondExpr: { kind: 'var', name: 'xs', range },
            body: [],
            range
        })

        const runLoop = (
            headerResult:
                | { kind: 'known_empty', canThrow: boolean, emptyNumeric?: boolean }
                | { kind: 'exact', count: number, canThrow: boolean, scalarValue?: string }
                | { kind: 'maybe_scalar', canThrow: boolean, scalarValue: string }
                | { kind: 'unknown', canThrow: boolean, unmodeledInput?: string },
            exactBudget: number,
            bodyTag?: string
        ): Set<string> => {
            let unrollSteps = 0
            return executeFieldLoop<Set<string>, string>({
                statement: makeStatement(),
                entryEnv: new Set(['item', 'before']),
                incomingConditional: false,
                captureThrowPoints: false,
                unroll: {
                    facts: { staticKeys: null, count: { kind: 'unknown' } },
                    keySubstitution: null,
                    canConsumeUnrollStep: () => unrollSteps < exactBudget,
                    consumeUnrollStep: () => {
                        unrollSteps += 1
                    }
                },
                budgets: {
                    canContinueLoopIter: () => true,
                    consumeLoopIter: () => {},
                    maxIterations: 4
                },
                ops: {
                    cloneEnv: env => new Set(env),
                    joinEnvs: envs => new Set(envs.flatMap(env => [...env])),
                    deleteVars: (env, vars) => {
                        for (const name of vars) env.delete(name)
                    },
                    clearLoopVar: (env, loopVar) => {
                        env.delete(loopVar)
                        env.add(`${loopVar}:empty`)
                    },
                    bindEmptyLoopVar: (env, loopVar) => {
                        env.delete(loopVar)
                        env.add(`${loopVar}:empty_numeric`)
                    },
                    bindUnmodeledLoopVar: (env, loopVar, input) => {
                        env.delete(loopVar)
                        env.add(`${loopVar}:unmodeled:${input}`)
                    },
                    bindLoopVar: (env, loopVar, value) => {
                        env.delete(loopVar)
                        env.add(`${loopVar}:${value}`)
                    },
                    evaluateForHeader: () => headerResult,
                    evaluateControlExpr: () => assert.fail('Serial for loop must not call evaluateControlExpr'),
                    execBody: (_body, env) => {
                        if (bodyTag != null) {
                            env.delete('item:empty')
                            env.add(bodyTag)
                        }
                        return {
                            env,
                            canFallThrough: true,
                            allPathsThrow: false,
                            hasNormalReturn: false,
                            returnEnvs: [],
                            breakEnvs: [],
                            continueEnvs: [],
                            throwEnvs: []
                        }
                    },
                    hasEnvChanged: () => ({ changed: false, hitDepthCap: false }),
                    onUnrollBudgetExceeded: () => {},
                    onNonConverged: () => {},
                    withUnspecializedLoopVars: fn => fn()
                }
            }).env
        }

        // Known-empty and unknown-count serial loops clear the previous binding via the zero-visit exit.
        assert.deepStrictEqual([...runLoop({ kind: 'known_empty', canThrow: false }, 4)].sort(), ['before', 'item:empty'])
        assert.deepStrictEqual([...runLoop({ kind: 'unknown', canThrow: false }, 4)].sort(), ['before', 'item:empty'])
        // Non-scalar body entry also uses clearLoopVar (retaining definite assignment while clearing struct versions).
        assert.deepStrictEqual([...runLoop({ kind: 'exact', count: 1, canThrow: false }, 4)].sort(), ['before', 'item:empty'])
        assert.deepStrictEqual([...runLoop({ kind: 'exact', count: 1, canThrow: false }, 0)].sort(), ['before', 'item:empty'])
        // Scalar binding applies on both exact execution and budget fallback.
        assert.deepStrictEqual([...runLoop({ kind: 'exact', count: 1, canThrow: false, scalarValue: 's' }, 4)].sort(), ['before', 'item:s'])
        assert.deepStrictEqual([...runLoop({ kind: 'exact', count: 1, canThrow: false, scalarValue: 's' }, 0)].sort(), ['before', 'item:s'])
        // After an exact prefix runs, budget fallback must not introduce a zero-visit empty binding alongside the body result.
        assert.deepStrictEqual([...runLoop({ kind: 'exact', count: 2, canThrow: false }, 1, 'item:body')].sort(), ['before', 'item:body'])
        // Known-empty numeric and maybe-scalar zero-visit exits preserve empty-numeric distinction.
        assert.deepStrictEqual([...runLoop({ kind: 'known_empty', canThrow: false, emptyNumeric: true }, 4)].sort(), ['before', 'item:empty_numeric'])
        assert.deepStrictEqual([...runLoop({ kind: 'maybe_scalar', canThrow: false, scalarValue: 's' }, 4)].sort(), ['before', 'item:empty_numeric', 'item:s'])
        assert.deepStrictEqual([...runLoop({ kind: 'unknown', canThrow: false, unmodeledInput: 'arr' }, 4)].sort(), ['before', 'item:empty', 'item:unmodeled:arr'])
    })

    it('reports always-throwing while retests and non-converging while exits through the shared loop runner', () => {
        const statement: Extract<FieldStmt, { kind: 'loop' }> = {
            kind: 'loop',
            loopKind: 'while',
            iterOrCondExpr: { kind: 'var', name: 'cond', range },
            body: [],
            range
        }

        const runWhile = (outcomes: Array<{ canBeTrue: boolean, canBeFalse: boolean, canThrow: boolean }>) => {
            let calls = 0
            let nonConverged = 0
            const result = executeFieldLoop<Set<string>, never>({
                statement,
                entryEnv: new Set(['entry']),
                incomingConditional: false,
                captureThrowPoints: true,
                unroll: {
                    facts: { staticKeys: null, count: { kind: 'unknown' } },
                    keySubstitution: null,
                    canConsumeUnrollStep: () => true,
                    consumeUnrollStep: () => {}
                },
                budgets: {
                    canContinueLoopIter: () => true,
                    consumeLoopIter: () => {},
                    maxIterations: 2
                },
                ops: {
                    cloneEnv: env => new Set(env),
                    joinEnvs: envs => new Set(envs.flatMap(env => [...env])),
                    deleteVars: (env, vars) => {
                        for (const name of vars) env.delete(name)
                    },
                    clearLoopVar: () => assert.fail('While loop must not clear a loop variable'),
                    bindEmptyLoopVar: () => assert.fail('While loop must not bind an empty loop variable'),
                    bindUnmodeledLoopVar: () => assert.fail('While loop must not bind an unmodeled loop variable'),
                    bindLoopVar: () => assert.fail('While loop must not bind a loop variable'),
                    evaluateForHeader: () => assert.fail('While loop must not call evaluateForHeader'),
                    evaluateControlExpr: () => outcomes[Math.min(calls++, outcomes.length - 1)],
                    execBody: (_body, env) => {
                        env.add('body')
                        return {
                            env,
                            canFallThrough: true,
                            allPathsThrow: false,
                            hasNormalReturn: false,
                            returnEnvs: [],
                            breakEnvs: [],
                            continueEnvs: [],
                            throwEnvs: []
                        }
                    },
                    hasEnvChanged: () => ({ changed: true, hitDepthCap: false }),
                    onUnrollBudgetExceeded: () => assert.fail('While loop must not report unroll budget exhaustion'),
                    onNonConverged: () => {
                        nonConverged += 1
                    },
                    withUnspecializedLoopVars: fn => fn()
                }
            })
            return { result, nonConverged }
        }

        const throwingRetest = runWhile([
            { canBeTrue: true, canBeFalse: false, canThrow: false },
            { canBeTrue: false, canBeFalse: false, canThrow: true }
        ])
        assert.strictEqual(throwingRetest.result.canFallThrough, false)
        assert.strictEqual(throwingRetest.result.allPathsThrow, true)
        assert.strictEqual(throwingRetest.result.throwEnvs.length, 1)
        assert.deepStrictEqual([...throwingRetest.result.throwEnvs[0]].sort(), ['body', 'entry'])
        assert.strictEqual(throwingRetest.nonConverged, 0)

        const diverging = runWhile([{ canBeTrue: true, canBeFalse: true, canThrow: false }])
        assert.strictEqual(diverging.result.canFallThrough, true)
        assert.deepStrictEqual([...diverging.result.env].sort(), ['body', 'entry'])
        assert.strictEqual(diverging.nonConverged, 1)
    })

    it('recognizes only proven empty numeric matrix literals in isEmptyNumericLiteralExpr', () => {
        const makeComposite = (rawText: string, isProvenNonCellScalar = true, subExprs: Array<Extract<FieldStmt, { kind: 'expr' }>['expr']> = []) => ({
            kind: 'composite' as const,
            subExprs,
            isProvenNonCellScalar,
            range,
            rawText
        })
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[]')), true)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[ ]')), true)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[;]')), true)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[ ; ]')), true)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[,,]')), false)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[]', false)), false)
        assert.strictEqual(isEmptyNumericLiteralExpr(makeComposite('[1]', true, [{ kind: 'literal', scalarType: 'numeric_or_logical', range }])), false)
        assert.strictEqual(isEmptyNumericLiteralExpr({ kind: 'literal', scalarType: 'string', stringValue: '', range }), false)
    })
})
