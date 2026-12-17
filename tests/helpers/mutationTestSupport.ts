// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import type { PlanningResult, PublishedMutation, RenameRefusal, SafeDeleteRefusal } from '../../src/refactoring/MutationPlanningSession'

export function assertPlanned (result: PlanningResult): asserts result is PublishedMutation {
    assert.ok(result.outcome === 'planned', result.outcome === 'refused' ? result.reasonCode : undefined)
    const keys = ['outcome', 'workspaceEdit', 'planToken']
    if ('summary' in result) {
        keys.push('summary')
        assert.strictEqual(typeof result.summary, 'string')
    }
    assert.deepStrictEqual(Object.keys(result).sort(), keys.sort())
    assert.ok((result.workspaceEdit.documentChanges?.length ?? 0) > 0)
    assert.ok(result.planToken.planId.length > 0)
    assert.match(result.planToken.editDigest, /^[a-f0-9]{64}$/)
}

export function assertRefused (
    result: PlanningResult,
    code: RenameRefusal['code'] | SafeDeleteRefusal['code']
): asserts result is RenameRefusal | SafeDeleteRefusal {
    assert.ok(result.outcome === 'refused')
    assert.strictEqual(result.code, code, result.reasonCode)
    assert.ok(result.reasonCode.trim().length > 0)
    assert.ok(['not_run', 'partial', 'complete'].includes(result.scan))
    const evidence = 'blockingReferences' in result ? 'blockingReferences' : 'collisions'
    const fields = ['failedFiles', 'skippedFiles', 'unresolvedCandidates', evidence]
    assert.deepStrictEqual(Object.keys(result).sort(), ['outcome', 'code', 'reasonCode', 'scan', ...fields].sort())
    assert.ok(Array.isArray(result.failedFiles))
    assert.ok(Array.isArray(result.skippedFiles))
    assert.ok(Array.isArray(result.unresolvedCandidates))
    for (const candidate of result.unresolvedCandidates) {
        assert.deepStrictEqual(Object.keys(candidate).sort(), ['causeCode', 'expression', 'range', 'uri'])
        assert.strictEqual('reason' in candidate, false)
    }
    assert.ok(Array.isArray('blockingReferences' in result ? result.blockingReferences : result.collisions))
}
