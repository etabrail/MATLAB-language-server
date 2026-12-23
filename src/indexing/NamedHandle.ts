// Copyright 2026 The MathWorks, Inc.

import { Position } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo, MatlabGlobalScopeInfo } from './FileInfoIndex'
import { extractNamedHandleTargetFromSpan, SourceIndex } from './MatlabSourceRecovery'
import { findFunctionHeaderEndOffset } from './StaticReceiverTypeResolver'

/** Match a single, unconditional named handle binding and a call in the
 * following statement. A lambda may capture the binding but cannot hide it. */
export function namedHandleAt (
    scope: MatlabFunctionScopeInfo | MatlabGlobalScopeInfo,
    source: SourceIndex, name: string, use: Position
): string | undefined {
    if (!(scope instanceof MatlabFunctionScopeInfo) || scope.functionScopes.size > 0 ||
        scope.inputArgs.has(name) || scope.globals.has(name)) return
    const definitions = scope.variables.get(name)?.definitions
    if (definitions?.length !== 1 || definitions[0].components.length !== 1) return
    const { range } = definitions[0]
    const start = source.positionToOffset(range.start)
    const header = findFunctionHeaderEndOffset(source, scope)
    if (start < header || source.text.slice(header, start).replace(/%[^\n]*/g, '').trim() !== '') return
    const end = source.positionToOffset(range.end)
    const before = source.text.slice(end, source.positionToOffset(use))
    const assignment = /^\s*=\s*(@[^;\n]+?)\s*;\s*([^;\n]*)$/.exec(before)
    if (assignment == null) return
    const prefix = assignment[2]
    if (/\b(?:eval|evalin|evalc|load|clear|assignin|run|global|persistent)\b/.test(prefix)) return
    for (const params of prefix.matchAll(/@\s*\(([^)]*)\)/g)) {
        if (params[1].split(',').some(p => p.trim() === name)) return
    }
    const value = assignment[1]
    return extractNamedHandleTargetFromSpan(value, 0, value.length) ?? undefined
}
