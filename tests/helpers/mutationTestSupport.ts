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
    if ('unresolvedCandidates' in result) {
        keys.push('unresolvedCandidates')
        assert.ok((result.unresolvedCandidates?.length ?? 0) > 0)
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
        const retiredKinds: Record<string, true> = {
            string_dispatch_reference: true,
            run_script_reference: true,
            destination_exists: true,
            filesystem_shadowing: true,
            primary_function_collision: true,
            local_function_collision: true,
            nested_function_collision: true,
            local_scope_collision: true,
            import_collision: true,
            function_conflict: true,
            accessor_collision: true,
            class_member_collision: true,
            constructor_name_collision: true,
            step2_exact_import_conflict: true,
            step2_exact_import_variable_conflict: true,
            step2_exact_import_nested_fn_conflict: true,
            builtin_shadowing: true,
            namespace_or_path_shadowing: true,
            namespace_precedence_shadowing: true,
            path_shadowing: true,
            shadows_bare_reference: true,
            simulink_model_shadowing: true,
            step1_variable_capture: true,
            step2_exact_import_capture: true,
            step2_import_hijack: true,
            step3_nested_function_capture: true,
            step4_local_function_capture: true,
            step5_wildcard_import_capture: true,
            step5_wildcard_reverse_capture: true,
            step6_private_function_capture: true,
            step7_object_function_capture: true,
            step8_simulink_model_capture: true,
            step9_current_folder_capture: true,
            step10_builtin_capture: true,
            step10_path_capture: true
        }
        const resourceCauses: Record<string, true> = {
            destination_exists: true,
            filesystem_shadowing: true
        }
        const siteCauses: Record<string, true> = {
            shadows_bare_reference: true,
            step1_variable_capture: true,
            step2_exact_import_capture: true,
            step2_import_hijack: true,
            step3_nested_function_capture: true,
            step4_local_function_capture: true,
            step5_wildcard_import_capture: true,
            step5_wildcard_reverse_capture: true,
            step6_private_function_capture: true,
            step7_object_function_capture: true,
            step8_simulink_model_capture: true,
            step9_current_folder_capture: true,
            step10_builtin_capture: true,
            step10_path_capture: true
        }
        const destinationCauses: Record<string, true> = {
            builtin_shadowing: true,
            namespace_or_path_shadowing: true,
            namespace_precedence_shadowing: true,
            path_shadowing: true,
            simulink_model_shadowing: true
        }
        for (const collision of result.collisions) {
            assert.strictEqual(collision.kind in retiredKinds, false, 'Unexpected retired collision kind')
            assert.strictEqual('expression' in collision, false)
            assert.strictEqual('message' in collision, false)
            assert.strictEqual(typeof collision.uri, 'string')
            if (collision.kind === 'resource_conflict') {
                assert.deepStrictEqual(Object.keys(collision).sort(), ['causes', 'kind', 'uri'])
                assert.ok('causes' in collision && Array.isArray(collision.causes))
                const causes: readonly unknown[] = collision.causes
                assert.ok(causes.length > 0 && causes.length <= 2)
                assert.ok(causes.every(cause => typeof cause === 'string' && cause in resourceCauses))
                assert.strictEqual(new Set(causes).size, causes.length)
                if (causes.length === 2) {
                    assert.deepStrictEqual(causes, ['destination_exists', 'filesystem_shadowing'])
                }
            } else if (collision.kind === 'binding_conflict') {
                assert.deepStrictEqual(Object.keys(collision).sort(), ['bindingKind', 'kind', 'range', 'uri'])
                assert.ok([
                    'variable', 'explicit_import', 'primary_function', 'local_function', 'nested_function',
                    'class_name', 'method', 'property', 'event', 'enumeration_member'
                ].includes(collision.bindingKind))
                assert.deepStrictEqual(Object.keys(collision.range).sort(), ['end', 'start'])
                assert.deepStrictEqual(Object.keys(collision.range.start).sort(), ['character', 'line'])
                assert.deepStrictEqual(Object.keys(collision.range.end).sort(), ['character', 'line'])
                assert.strictEqual('causes' in collision, false)
                assert.strictEqual('relatedUri' in collision, false)
            } else if (collision.kind === 'site_conflict') {
                const keys = ['cause', 'kind', 'range', 'uri', ...('relatedUri' in collision ? ['relatedUri'] : [])]
                assert.deepStrictEqual(Object.keys(collision).sort(), keys.sort())
                assert.ok(collision.cause in siteCauses, `Unexpected site cause: ${collision.cause}`)
                assert.deepStrictEqual(Object.keys(collision.range).sort(), ['end', 'start'])
                assert.deepStrictEqual(Object.keys(collision.range.start).sort(), ['character', 'line'])
                assert.deepStrictEqual(Object.keys(collision.range.end).sort(), ['character', 'line'])
            } else {
                assert.strictEqual(collision.kind, 'destination_conflict')
                const keys = ['cause', 'kind', 'uri', ...('relatedUri' in collision ? ['relatedUri'] : [])]
                assert.deepStrictEqual(Object.keys(collision).sort(), keys.sort())
                assert.ok(collision.cause in destinationCauses, `Unexpected destination cause: ${collision.cause}`)
            }
        }
    }
}
