// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import { executeFieldLoop } from '../../src/indexing/FieldLoopExecution'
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
            return executeFieldLoop<Set<string>>({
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
})
