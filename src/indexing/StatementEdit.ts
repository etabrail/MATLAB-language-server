// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from './FileInfoIndex'

type Scope = CodeInfo['globalScope']['functionScopes'][number]
type Identifier = Scope['variableReferences'][number]
type Block = CodeInfo['conditionalBlocks'][number]

interface StatementEdit {
    scope: Scope
    start: number
    delta: number
    definitions: Identifier[]
    references: Identifier[]
    calls: Scope['functionOrUnboundReferences']
    blocks: Block[]
}

function identifier (line: number, text: string, name: string, offset: number): Identifier {
    const col = text.indexOf(name, offset)
    const range: Identifier['range'] = [line, col, line, col + name.length]
    return { name, range, components: [{ name, range }] }
}

// The next statement must start at a boundary established by the MATLAB parse.
function atBoundary (scope: Scope, lines: string[], line: number, blocks: Block[]): boolean {
    if (line === scope.range[2]) return /^\s*end\s*$/.test(lines[line])
    if (scope.nestedScopes.some(child => child.range[0] === line)) return true
    if (blocks.some(block => block.range[0] === line)) return true
    return scope.variableDefinitions.some(ref => ref.range[0] === line &&
        ref.range[1] === lines[line].search(/\S/) && /^\s*[A-Za-z]\w*\s*=/.test(lines[line]))
}

/** Identify an insertion or deletion of complete assignments, optionally in one if block. */
export function planStatementEdit (data: CodeInfo, before: string[], after: string[], reserved: Set<string>): StatementEdit | undefined {
    if (data.sections.length !== 1 || data.sections[0].isExplicit) return
    const delta = after.length - before.length
    const longer = delta > 0 ? after : before
    const shorter = delta > 0 ? before : after

    // Locate the splice across renames and numeric edits. The token pass checks each change.
    const pattern = (line: string): string => line.replace(/\w+(?=\()|\b\d+\b/g, '#')
    let start = 0
    while (start < shorter.length && (shorter[start] === longer[start] ||
        pattern(shorter[start]) === pattern(longer[start]))) start++
    const next = start + Math.max(0, -delta)
    const contains = (candidate: Scope): boolean => candidate.range[0] < start && next <= candidate.range[2]
    const enclosing: Scope[] = []
    let scopes = data.globalScope.functionScopes
    for (let owner = scopes.find(contains); owner != null; owner = scopes.find(contains)) {
        enclosing.push(owner)
        scopes = owner.nestedScopes
    }
    const scope = enclosing[enclosing.length - 1]
    if (scope == null || !atBoundary(scope, before, next, data.conditionalBlocks)) return

    const edit: StatementEdit = { scope, start, delta, definitions: [], references: [], calls: [], blocks: [] }
    // Input and output parameters keep their bindings when the statements disappear.
    const parameters = new Set([...scope.inputArgs, ...scope.outputArgs])
    let first = start
    let last = start + Math.abs(delta) - 1
    const condition = /^\s*if\s+([A-Za-z]\w*)\s*(?:[<>]=?|==|~=)\s*-?\d+\s*$/.exec(longer[first])
    if (condition != null) {
        if (!parameters.has(condition[1]) || !/^\s*end\s*$/.test(longer[last]) || last < first + 2) return
        const a = longer[first].indexOf('if')
        const b = longer[last].indexOf('end')
        edit.blocks.push({
            range: [first, a, last, b + 3],
            startKeywordRange: [first, a, first, a + 2],
            endKeywordRange: [last, b, last, b + 3],
            middleKeywordRanges: []
        })
        edit.references.push(identifier(first, longer[first], condition[1], a + 2))
        first++
        last--
    }

    for (let line = first; line <= last; line++) {
        const text = longer[line]
        const assign = /^\s*([A-Za-z]\w*)\s*=\s*(.*?)\s*;\s*$/.exec(text)
        if (assign == null || !parameters.has(assign[1])) return
        const target = identifier(line, text, assign[1], 0)
        edit.definitions.push(target)
        edit.references.push(target)
        const rhs = assign[2]
        const offset = text.indexOf('=') + 1
        const call = /^([A-Za-z]\w{0,62})\(\s*([A-Za-z]\w*)\s*\)$/.exec(rhs)
        if (call != null) {
            const [, name, arg] = call
            if (!parameters.has(arg) || reserved.has(name) ||
                enclosing.some(s => s.variableDefinitions.some(ref => ref.name === name) ||
                    s.variableReferences.some(ref => ref.name === name))) return
            edit.calls.push({ ...identifier(line, text, name, offset), firstArgIdName: arg })
            edit.references.push(identifier(line, text, arg, text.indexOf('(') + 1))
        } else {
            if (!/^(?:[A-Za-z]\w*|\d+)(?:\s*[-+*/]\s*(?:[A-Za-z]\w*|\d+))?$/.test(rhs)) return
            let col = offset
            for (const name of rhs.match(/[A-Za-z]\w*/g) ?? []) {
                if (!parameters.has(name)) return
                const ref = identifier(line, text, name, col)
                edit.references.push(ref)
                col = ref.range[3]
            }
        }
    }
    return edit
}
