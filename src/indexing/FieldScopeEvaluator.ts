// Copyright 2026 The MathWorks, Inc.

import type { FieldBlockOutcome } from './FieldControlFlow'
import type { FieldStmt } from './FieldPathExtractor'

export interface FieldBlockExecutionResult<TEnv> extends FieldBlockOutcome<TEnv> {
    readonly returnEnvs: TEnv[]
    readonly breakEnvs: TEnv[]
    readonly continueEnvs: TEnv[]
    readonly throwEnvs: TEnv[]
}

/** Mutable execution state and destination-specific environments for one block. */
export class FieldBlockExecution<TEnv> {
    env: TEnv
    conditional: boolean
    sawNormalReturn = false
    readonly returnEnvs: TEnv[] = []
    readonly breakEnvs: TEnv[] = []
    readonly continueEnvs: TEnv[] = []
    readonly throwEnvs: TEnv[] = []

    constructor (
        env: TEnv,
        conditional: boolean,
        private readonly cloneEnv: (env: TEnv) => TEnv
    ) {
        this.env = env
        this.conditional = conditional
    }

    outcome (
        canFallThrough: boolean,
        allPathsThrow = false,
        hasNormalReturn = this.sawNormalReturn
    ): FieldBlockExecutionResult<TEnv> {
        return {
            env: this.env,
            canFallThrough,
            hasNormalReturn,
            allPathsThrow,
            returnEnvs: this.returnEnvs,
            breakEnvs: this.breakEnvs,
            continueEnvs: this.continueEnvs,
            throwEnvs: this.throwEnvs
        }
    }

    recordReturn (): FieldBlockExecutionResult<TEnv> {
        this.sawNormalReturn = true
        this.returnEnvs.push(this.cloneEnv(this.env))
        return this.outcome(false)
    }

    recordBreak (): FieldBlockExecutionResult<TEnv> {
        this.breakEnvs.push(this.cloneEnv(this.env))
        return this.outcome(false)
    }

    recordContinue (): FieldBlockExecutionResult<TEnv> {
        this.continueEnvs.push(this.cloneEnv(this.env))
        return this.outcome(false)
    }

    recordThrow (): void {
        this.throwEnvs.push(this.cloneEnv(this.env))
    }
}

export interface FieldScopeEvaluatorOps<TEnv, TOutcome extends FieldBlockOutcome<TEnv>> {
    readonly mayThrowStatement: (statement: FieldStmt) => boolean
    readonly recordThrowPoint: () => void
    readonly executeStatement: (statement: FieldStmt, statementIndex: number) => TOutcome | null
    readonly isMandatoryThrow: (error: unknown) => boolean
    readonly mandatoryThrowOutcome: () => TOutcome
    readonly fallthroughOutcome: () => TOutcome
}

/** Owns statement sequencing for one scope invocation; construct-specific evaluation stays in its caller. */
export class FieldScopeEvaluator<TEnv, TOutcome extends FieldBlockOutcome<TEnv>> {
    constructor (private readonly ops: FieldScopeEvaluatorOps<TEnv, TOutcome>) {}

    execute (statements: readonly FieldStmt[], captureThrowPoints: boolean): TOutcome {
        for (let statementIndex = 0; statementIndex < statements.length; statementIndex++) {
            const statement = statements[statementIndex]
            if (captureThrowPoints && this.ops.mayThrowStatement(statement)) {
                this.ops.recordThrowPoint()
            }
            try {
                const result = this.ops.executeStatement(statement, statementIndex)
                if (result != null) {
                    return result
                }
            } catch (error) {
                if (!this.ops.isMandatoryThrow(error)) {
                    throw error
                }
                return this.ops.mandatoryThrowOutcome()
            }
        }
        return this.ops.fallthroughOutcome()
    }
}
