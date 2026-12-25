// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import { BoundScopeFieldIR, FieldCallExpr, FieldExpr } from './FieldPathExtractor'

export interface CellEntries {
    readonly scope: BoundScopeFieldIR
    readonly values: readonly FieldExpr[]
}

/** Accept a literal key in a record, or a parameter forwarded directly by a
 * single-statement record constructor. The caller checks scalar shape. */
function recordKey (entry: FieldExpr, field: string, scope: BoundScopeFieldIR, calls: FieldCallAnalysis): string | undefined {
    let value = entry
    let parameter: ((name: string) => FieldExpr | undefined) | undefined
    if (entry.kind === 'call') {
        const factory = calls.getBound(scope, entry.calleeName)
        if (typeof factory !== 'object' || factory.statements.length !== 1 || factory.inputParams.length !== entry.args.length ||
            factory.isClassMethod || factory.hasSelfWorkspaceMutation || factory.hasCallerWorkspaceMutation) return
        const stmt = factory.statements[0]
        if (stmt.kind !== 'assign' || stmt.lhs.kind !== 'var' || stmt.lhs.name !== factory.outputParams[0]) return
        value = stmt.rhs
        parameter = name => entry.args[factory.inputParams.indexOf(name)]
    }
    if (value.kind !== 'struct_literal') return
    const member = value.operands.find(op => op.knownKey?.key === field)?.valueExpr
    const key = member?.kind === 'var' ? parameter?.(member.name) : member
    if (key?.kind === 'literal') return key.stringValue
}

/** A pure projection such as cellfun(@(v) char(v.name), rows, 'UniformOutput', false). */
export function projectedKeys (
    call: FieldCallExpr, entries: CellEntries, scope: BoundScopeFieldIR, calls: FieldCallAnalysis
): string[] | undefined {
    const [fn, , option, flag] = call.args
    if (call.args.length !== 4 || fn.kind !== 'anonymous_func' || fn.params.length !== 1 ||
        option.kind !== 'literal' || option.stringValue !== 'UniformOutput' ||
        flag.kind !== 'literal' || flag.logicalValue !== false ||
        calls.isBuiltinShadowedInWorkspace(scope, 'cellfun')) return
    const body = fn.bodyExpr
    if (body.kind !== 'call' || body.calleeName !== 'char' || body.args.length !== 1 ||
        calls.isBuiltinShadowedInWorkspace(scope, 'char')) return
    const read = body.args[0]
    if (read.kind !== 'dotted_access' || read.rootName !== fn.params[0] || read.path.length !== 1) return
    const keys: string[] = []
    for (const value of entries.values) {
        const key = recordKey(value, read.path[0], entries.scope, calls)
        if (key == null) return
        keys.push(key)
    }
    return keys
}
