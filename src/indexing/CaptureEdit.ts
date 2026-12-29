// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from './FileInfoIndex'

type Scope = CodeInfo['globalScope']['functionScopes'][number]
type Identifier = Scope['variableReferences'][number]
type References = Pick<Scope, 'variableReferences' | 'functionOrUnboundReferences'>
export type Captures = Map<Scope, References>

// A retained line may have several assignments and a trailing comment.
const assignment = /^\s*([A-Za-z]\w*)\s*=\s*[\w(),+*/\s.[\]:-]+$/

function acceptsLine (text: string, names: Set<string>): boolean {
    const code = text.split('%', 1)[0].trimEnd()
    // A bare colon forces indexing even without a parent binding, unlike a range such as 1:2.
    if (/:\s*[,)]/.test(code)) return false
    const parts = code.endsWith(';') ? code.slice(0, -1).split(';') : code.split(';')
    return parts.every(part => {
        const match = assignment.exec(part)
        return match != null && !names.has(match[1])
    })
}

function position (a: Identifier, b: Identifier): number {
    return a.range[0] === b.range[0] ? a.range[1] - b.range[1] : a.range[0] - b.range[0]
}

function rebind (
    scope: Scope, lines: string[], affected: Set<number>, names: Set<string>, bound: Set<string>
): References | undefined {
    for (const line of affected) {
        if (!acceptsLine(lines[line], names)) return
    }

    const variables: Identifier[] = []
    const calls: Scope['functionOrUnboundReferences'] = []
    const pending: Identifier[] = []
    const reads = new Set(bound)
    // MATLAB stores obj.field under its full name. Only the first component can be captured.
    for (const ref of scope.variableReferences) {
        if (!affected.has(ref.range[0])) variables.push(ref)
        else if (names.has(ref.components[0].name) && !bound.has(ref.components[0].name)) pending.push(ref)
        else {
            reads.add(ref.name)
            variables.push(ref)
        }
    }
    for (const ref of scope.functionOrUnboundReferences) {
        if (!affected.has(ref.range[0])) calls.push(ref)
        else if (bound.has(ref.components[0].name)) variables.push({ name: ref.name, range: ref.range, components: ref.components })
        else pending.push(ref)
    }

    // In f(g), binding g also changes the dispatch information on f.
    for (const { name, range, components } of pending) {
        const arg = /^\s*\(\s*([A-Za-z]\w*)\s*[,)]/.exec(lines[range[0]].slice(range[3]))?.[1]
        const call = { name, range, components }
        calls.push(components.length === 1 && arg != null && reads.has(arg) ? { ...call, firstArgIdName: arg } : call)
    }
    return { variableReferences: variables.sort(position), functionOrUnboundReferences: calls.sort(position) }
}

/** Account for every retained use of an edited local, including uses in descendants. */
export function planCaptures (
    scope: Scope, before: string[], after: string[], first: number, end: number,
    oldNames: Set<string>, newNames: Set<string>, captures: Captures
): boolean {
    if (oldNames.size === 0 && newNames.size === 0) return true
    const names = new Set([...oldNames, ...newNames])
    const word = new RegExp('\\b(?:' + [...names].join('|') + ')\\b')
    const affected = new Map<Scope, Set<number>>()
    for (let i = 0; i < before.length; i++) {
        if (i >= first && i < end) continue
        const text = before[i]
        const retained = after[i < first ? i : i + after.length - before.length]
        if (text !== retained && word.test(retained)) return false
        if (!word.test(text) || /^[ \t]*%/.test(text)) continue
        if (text !== retained) return false
        let owner = scope
        for (;;) {
            const child = owner.nestedScopes.find(c => c.range[0] < i && i < c.range[2])
            if (child == null) break
            owner = child
        }
        if (owner === scope) return false
        const lines = affected.get(owner) ?? new Set<number>()
        lines.add(i)
        affected.set(owner, lines)
    }
    for (const [child, lines] of affected) {
        const refs = rebind(child, before, lines, names, newNames)
        if (refs == null) return false
        captures.set(child, refs)
    }
    return true
}
