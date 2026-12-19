// Copyright 2026 The MathWorks, Inc.

import type { FieldBlockOutcome } from './FieldControlFlow'
import type { FieldStmt } from './FieldPathExtractor'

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
