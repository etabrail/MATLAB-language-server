// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from './FileInfoIndex'
import { planStatementEdit } from './StatementEdit'

type Scope = CodeInfo['globalScope']['functionScopes'][number]
type Span = Scope['range']
type Identifier = Scope['variableReferences'][number]
type Call = Scope['functionOrUnboundReferences'][number]

const RESERVED = new Set([
    'arguments', 'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

interface LineMove {
    line: number
    indent: number
}

/** Match code lines exactly apart from indentation and whole lines of ordinary comments or whitespace. */
function planLayoutEdit (data: CodeInfo, before: string[], after: string[], first: number): Map<number, LineMove> | undefined {
    // Preserve the endpoints of the implicit section. A final newline has its own empty line.
    const last = before.length - 1
    const end = after.length - 1
    if (last === 0 || end === 0 || data.sections.length !== 1 || data.sections[0].isExplicit ||
        before[0] !== after[0] || before[last] !== after[end]) return

    const padding = /^[ \t]*(?:%(?:[ \t].*)?)?$/
    const moves = new Map<number, LineMove>()
    let i = Math.min(first, last, end)
    let j = i
    while (i < last || j < end) {
        if (i < last && padding.test(before[i])) {
            i++
            continue
        }
        if (j < end && padding.test(after[j])) {
            j++
            continue
        }
        if (i >= last || j >= end) return
        if (before[i] !== after[j]) {
            const code = before[i].replace(/^[ \t]+/, '')
            if (code.startsWith('%') || code !== after[j].replace(/^[ \t]+/, '')) return
        }
        if (i !== j || before[i].length !== after[j].length) {
            moves.set(i, { line: j, indent: after[j].length - before[i].length })
        }
        i++
        j++
    }
    if (last !== end) moves.set(last, { line: end, indent: 0 })
    return moves
}

/** Update layout, statements, decimal digits or a direct call rename in the coordinates of the old parse. */
export default function updateFunctionParse (data: CodeInfo, before: string, after: string): CodeInfo | undefined {
    if (data.hasClassInfo || data.globalScope.functionScopes.length === 0 ||
        !/^\s*function\b/.test(before) || /\.\.\.|^\s*%\{|\barguments\b/m.test(before)) return
    // A script can start with a function. Only identifiers inside functions are relocated below.
    const { variableDefinitions, variableReferences, functionOrUnboundReferences } = data.globalScope
    if (variableDefinitions.length > 0 || variableReferences.length > 0 || functionOrUnboundReferences.length > 0) return

    const oldLines = before.split('\n')
    const newLines = after.split('\n')
    let first = 0
    while (first < oldLines.length && oldLines[first] === newLines[first]) first++
    if (first === oldLines.length && first === newLines.length) return data
    const layout = planLayoutEdit(data, oldLines, newLines, first)
    if (layout?.size === 0) return data
    const edit = layout == null ? planStatementEdit(data, oldLines, newLines, first, RESERVED) : undefined
    if (edit == null && layout == null && oldLines.length !== newLines.length) return

    let rename: { from: string, to: string } | undefined
    const shifts = new Map<number, Array<{ end: number, delta: number }>>()
    const tokenLines = layout == null ? oldLines.length : 0
    for (let line = first; line < tokenLines; line++) {
        // The statement pass checked the replaced lines. Compare the suffix in its new coordinates.
        if (edit != null && line >= edit.start && line < edit.end) continue
        const nextLine = edit != null && line >= edit.end ? line + edit.delta : line
        if (oldLines[line] === newLines[nextLine]) continue
        // Keep separators intact. Exclude quoted text, comments and command escapes on edited lines.
        if (/['"%!]|[^\t\x20-\x7E]/.test(oldLines[line])) return
        const old = oldLines[line].split(/(\w+)/)
        const next = newLines[nextLine].split(/(\w+)/)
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

    // A trailing newline can put a section endpoint on the empty row with the previous row's width.
    const last = oldLines.length - 1
    if (oldLines[last] === '' && shifts.has(last - 1) &&
        data.sections.some(section => section.isExplicit && section.range[2] === last)) return

    if (rename != null) {
        if (rename.from === 'load' || rename.to === 'load') return
        // A partial rename or a collision can change name resolution.
        if (new RegExp('\\b' + rename.to + '\\b').test(before) ||
            new RegExp('\\b' + rename.from + '\\b').test(after)) return
    } else if (layout == null && shifts.size === 0 && edit == null) {
        return data
    }

    const column = (line: number, col: number): number => {
        if (layout != null) return col + (layout.get(line)?.indent ?? 0)
        const changes = shifts.get(line)
        if (changes == null) return col
        let result = col
        for (const change of changes) {
            if (col < change.end) break
            result += change.delta
        }
        return result
    }
    const row = (line: number): number => {
        if (edit != null && line >= edit.start) return line + edit.delta
        return layout?.get(line)?.line ?? line
    }
    const move = (r: Span): Span => {
        const start = column(r[0], r[1])
        const end = column(r[2], r[3])
        if (start === r[1] && end === r[3] && row(r[0]) === r[0] && row(r[2]) === r[2]) return r
        return [row(r[0]), start, row(r[2]), end]
    }

    // Share unaffected identifiers with the previous generation. Never mutate its ranges.
    const relocate = <T extends { range: Span }>(item: T): T => {
        const range = move(item.range)
        return range === item.range ? item : { ...item, range }
    }
    const identifier = <T extends Identifier>(ref: T): T => {
        if (layout != null) {
            if (ref.range[0] === ref.range[2] && !layout.has(ref.range[0])) return ref
        } else if (!shifts.has(ref.range[0]) && row(ref.range[2]) === ref.range[2]) return ref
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
    // MATLAB emits blocks in closing order. Identifiers in an accepted edit follow their starting positions.
    const splice = <T extends { range: Span }>(
        items: T[], transform: (item: T) => T, added?: T[], edge: 0 | 2 = 0
    ): T[] => {
        if (edit == null || added == null) return items.map(transform)
        const result: T[] = []
        let i = 0
        while (i < items.length && items[i].range[edge] < edit.start) result.push(transform(items[i++]))
        while (i < items.length && items[i].range[edge] < edit.end) i++
        for (const item of added) result.push(item)
        while (i < items.length) result.push(transform(items[i++]))
        return result
    }

    let declarations = 0
    const visit = (scope: Scope, nested: boolean): Scope => {
        const change = edit?.scope === scope ? edit : undefined
        const refs = edit?.captures.get(scope) ?? scope
        let declarationNameId = relocate(scope.declarationNameId)
        if (nested && rename != null && declarationNameId.name === rename.from) {
            declarations++
            declarationNameId = { ...declarationNameId, name: rename.to }
        }
        return {
            ...scope,
            range: move(scope.range),
            declarationNameId,
            variableDefinitions: splice(scope.variableDefinitions, identifier, change?.definitions),
            variableReferences: splice(refs.variableReferences, identifier, change?.references),
            functionOrUnboundReferences: splice(refs.functionOrUnboundReferences, call, change?.calls),
            nestedScopes: scope.nestedScopes.map(child => visit(child, true))
        }
    }

    const functionScopes = data.globalScope.functionScopes.map(scope => visit(scope, false))
    // A nested function has one declaration here. A call to another file has none.
    // Every other occurrence must be a direct call recorded by the previous parse.
    if (rename != null && (declarations > 1 ||
        before.match(new RegExp('\\b' + rename.from + '\\b', 'g'))?.length !== calls + declarations)) return

    return {
        ...data,
        globalScope: { ...data.globalScope, functionScopes },
        sections: data.sections.map(relocate),
        classReferences: data.classReferences.map(relocate),
        conditionalBlocks: splice(data.conditionalBlocks, block => ({
            ...block,
            range: move(block.range),
            startKeywordRange: move(block.startKeywordRange),
            endKeywordRange: move(block.endKeywordRange),
            middleKeywordRanges: block.middleKeywordRanges.map(move)
        }), edit?.blocks, 2)
    }
}
