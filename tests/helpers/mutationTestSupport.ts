// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import type { PlanningResult, PublishedMutation, RenameRefusal, SafeDeleteRefusal } from '../../src/refactoring/MutationPlanningSession'

export function assertPlanned (result: PlanningResult): asserts result is PublishedMutation {
    assert.ok(result.outcome === 'planned', result.outcome === 'refused' ? result.reason : undefined)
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
    assert.strictEqual(result.code, code, result.reason)
    assert.ok(result.reason.trim().length > 0)
    const evidence = 'blockingReferences' in result ? 'blockingReferences' : 'collisions'
    const fields = ['failedFiles', 'skippedFiles', 'unresolvedCandidates', evidence]
    assert.deepStrictEqual(Object.keys(result).sort(), ['outcome', 'code', 'reason', ...fields].sort())
    assert.ok(Array.isArray(result.failedFiles))
    assert.ok(Array.isArray(result.skippedFiles))
    assert.ok(Array.isArray(result.unresolvedCandidates))
    assert.ok(Array.isArray('blockingReferences' in result ? result.blockingReferences : result.collisions))
}
