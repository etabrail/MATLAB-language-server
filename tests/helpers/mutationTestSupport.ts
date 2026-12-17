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

const BLOCKING_ROLES: Record<string, true> = {
    identifier: true,
    import: true,
    metaclass: true,
    string_dispatch: true,
    run_script: true
}
const EXPRESSION_ROLES: Record<string, true> = { string_dispatch: true, run_script: true }

export function assertRefused (
    result: PlanningResult,
    code: RenameRefusal['code'] | SafeDeleteRefusal['code']
): asserts result is RenameRefusal | SafeDeleteRefusal {
    assert.ok(result.outcome === 'refused')
    assert.strictEqual(result.code, code, result.reasonCode)
    assert.ok(result.reasonCode.trim().length > 0)
    assert.ok(['not_run', 'partial', 'complete'].includes(result.scan))
    const isRename = 'collisions' in result
    const fields = ['failedFiles', 'skippedFiles', 'unresolvedCandidates', 'blockingSites', ...(isRename ? ['collisions'] : [])]
    assert.deepStrictEqual(Object.keys(result).sort(), ['outcome', 'code', 'reasonCode', 'scan', ...fields].sort())
    assert.ok(Array.isArray(result.failedFiles))
    assert.ok(Array.isArray(result.skippedFiles))
    assert.ok(Array.isArray(result.unresolvedCandidates))
    for (const candidate of result.unresolvedCandidates) {
        assert.deepStrictEqual(Object.keys(candidate).sort(), ['causeCode', 'expression', 'range', 'uri'])
        assert.strictEqual('reason' in candidate, false)
    }
    assert.ok(Array.isArray(result.blockingSites))
    for (const site of result.blockingSites) {
        assert.ok(site.role in BLOCKING_ROLES, `Unexpected blocking site role: ${site.role}`)
        const hasExpression = site.role in EXPRESSION_ROLES
        const expectedKeys = hasExpression ? ['expression', 'range', 'role', 'uri'] : ['range', 'role', 'uri']
        assert.deepStrictEqual(Object.keys(site).sort(), expectedKeys)
        assert.strictEqual(typeof site.uri, 'string')
        if (hasExpression) {
            assert.ok('expression' in site && typeof site.expression === 'string' && site.expression.length > 0)
        }
    }
    if (isRename) {
        assert.ok(Array.isArray(result.collisions))
        const retiredKinds: Record<string, true> = { string_dispatch_reference: true, run_script_reference: true }
        for (const collision of result.collisions) {
            assert.strictEqual(collision.kind in retiredKinds, false)
            const keys = ['kind', 'uri', ...('range' in collision ? ['range'] : []), ...('relatedUri' in collision ? ['relatedUri'] : [])]
            assert.deepStrictEqual(Object.keys(collision).sort(), keys.sort())
            assert.strictEqual('expression' in collision, false)
        }
    }
}
