// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from './FileInfoIndex'

type Scope = CodeInfo['globalScope']['functionScopes'][number]
type Span = Scope['range']
type Identifier = Scope['variableReferences'][number]
type Call = Scope['functionOrUnboundReferences'][number]

const RESERVED = new Set([
    'arguments', 'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

/** Update decimal digits and a consistent nested function rename. Leave other edits to MATLAB. */
export default function updateFunctionParse (data: CodeInfo, before: string, after: string): CodeInfo | undefined {
    if (data.hasClassInfo || data.globalScope.functionScopes.length === 0 ||
        !/^\s*function\b/.test(before) || /\.\.\.|^\s*%\{|\barguments\b/m.test(before)) return

    const oldLines = before.split('\n')
    const newLines = after.split('\n')
    if (oldLines.length !== newLines.length) return

    let rename: { from: string, to: string } | undefined
    const shifts = new Map<number, Array<{ end: number, delta: number }>>()
    for (let line = 0; line < oldLines.length; line++) {
        if (oldLines[line] === newLines[line]) continue
        // Keep separators intact. Exclude quoted text, comments and command escapes on edited lines.
        if (/['"%!]|[^\t\x20-\x7E]/.test(oldLines[line])) return
        const old = oldLines[line].split(/(\w+)/)
        const next = newLines[line].split(/(\w+)/)
        if (old.length !== next.length) return

        let end = 0
        for (let i = 0; i < old.length; i++) {
            const from = old[i]
            const to = next[i]
            end += from.length
            if (from === to) continue
            if (i % 2 === 0) return
            if (!(/^\d+$/.test(from) && /^\d+$/.test(to))) {
                if (!/^[A-Za-z]\w{0,62}$/.test(from) || !/^[A-Za-z]\w{0,62}$/.test(to) ||
                    RESERVED.has(to) || !old[i + 1].startsWith('(')) return
                rename ??= { from, to }
                if (from !== rename.from || to !== rename.to) return
            }
            if (to.length !== from.length) {
                const changes = shifts.get(line) ?? []
                changes.push({ end, delta: to.length - from.length })
                shifts.set(line, changes)
            }
        }
    }

    if (rename != null) {
        // A partial rename or a collision can change name resolution.
        if (new RegExp('\\b' + rename.to + '\\b').test(before) ||
            new RegExp('\\b' + rename.from + '\\b').test(after)) return
    } else if (shifts.size === 0) {
        return data
    }

    const column = (line: number, col: number): number => {
        const changes = shifts.get(line)
        if (changes == null) return col
        let result = col
        for (const change of changes) {
            if (col < change.end) break
            result += change.delta
        }
        return result
    }
    const move = (r: Span): Span => {
        const start = column(r[0], r[1])
        const end = column(r[2], r[3])
        return start === r[1] && end === r[3] ? r : [r[0], start, r[2], end]
    }

    // Share unaffected identifiers with the previous generation. Never mutate its ranges.
    const relocate = <T extends { range: Span }>(item: T): T => {
        const range = move(item.range)
        return range === item.range ? item : { ...item, range }
    }
    const identifier = <T extends Identifier>(ref: T): T => {
        if (!shifts.has(ref.range[0])) return ref
        return { ...ref, range: move(ref.range), components: ref.components.map(relocate) }
    }
    let calls = 0
    const call = (ref: Call): Call => {
        let result = identifier(ref)
        if (rename != null && ref.name === rename.from && ref.components.length === 1) {
            calls++
            result = { ...result, name: rename.to, components: [{ ...result.components[0], name: rename.to }] }
        }
        if (rename != null && ref.firstArgIdName === rename.from) result = { ...result, firstArgIdName: rename.to }
        return result
    }
    let declarations = 0
    const visit = (scope: Scope, nested: boolean): Scope => {
        let declarationNameId = relocate(scope.declarationNameId)
        if (nested && rename != null && declarationNameId.name === rename.from) {
            declarations++
            declarationNameId = { ...declarationNameId, name: rename.to }
        }
        return {
            ...scope,
            range: move(scope.range),
            declarationNameId,
            variableDefinitions: scope.variableDefinitions.map(identifier),
            variableReferences: scope.variableReferences.map(identifier),
            functionOrUnboundReferences: scope.functionOrUnboundReferences.map(call),
            nestedScopes: scope.nestedScopes.map(child => visit(child, true))
        }
    }

    const functionScopes = data.globalScope.functionScopes.map(scope => visit(scope, false))
    // Account for every occurrence using the previous parser's declaration and direct calls.
    if (rename != null && (declarations !== 1 ||
        before.match(new RegExp('\\b' + rename.from + '\\b', 'g'))?.length !== calls + 1)) return

    return {
        ...data,
        globalScope: { ...data.globalScope, functionScopes },
        sections: data.sections.map(relocate),
        classReferences: data.classReferences.map(relocate),
        conditionalBlocks: data.conditionalBlocks.map(block => ({
            ...block,
            range: move(block.range),
            startKeywordRange: move(block.startKeywordRange),
            endKeywordRange: move(block.endKeywordRange),
            middleKeywordRanges: block.middleKeywordRanges.map(move)
        }))
    }
}
