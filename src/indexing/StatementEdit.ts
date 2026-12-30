// Copyright 2026 The MathWorks, Inc.

import { type Captures, planCaptures } from './CaptureEdit'
import type { CodeInfo } from './FileInfoIndex'

type Scope = CodeInfo['globalScope']['functionScopes'][number]
type Identifier = Scope['variableReferences'][number]
type Block = CodeInfo['conditionalBlocks'][number]

interface StatementEdit {
    scope: Scope
    start: number
    end: number // First retained line in the old source.
    delta: number
    definitions: Identifier[]
    references: Identifier[]
    calls: Scope['functionOrUnboundReferences']
    blocks: Block[]
    captures: Captures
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

// MATLAB lists declared names before assignments and loop variables after them, regardless of position.
function hasGroupedNames (scope: Scope, lines: string[]): boolean {
    for (let line = scope.range[0]; line <= scope.range[2]; line++) {
        const col = lines[line].search(/\b(?:for|parfor|persistent|global)\b/)
        // Skip comments and nested bodies. After a quote, a percent sign may belong to a string.
        if (col < 0 || /^[^'"%]*%/.test(lines[line].slice(0, col))) continue
        if (!scope.nestedScopes.some(child => child.range[0] < line && line < child.range[2])) return true
    }
    return false
}

/** Identify a run of assignments or a complete if block in one function. */
export function planStatementEdit (
    data: CodeInfo, before: string[], after: string[], start: number, reserved: Set<string>
): StatementEdit | undefined {
    if (data.sections.length !== 1 || data.sections[0].isExplicit) return
    const delta = after.length - before.length
    const shorter = delta > 0 ? before : after
    const longer = delta > 0 ? after : before

    // An exact prefix and suffix delimit a replacement. Check both sides for changes to bindings.
    let end = before.length
    while (end > start && end + delta > start && before[end - 1] === after[end + delta - 1]) end--
    // Leave a single line of digit changes to the token pass. It can reuse all identifiers.
    if (delta === 0 && end === start + 1 &&
        before[start].replace(/\b\d+\b/g, '#') === after[start].replace(/\b\d+\b/g, '#')) return
    if (end > start && end + delta > start) {
        const replacement = planSplice(data, before, after, start, end, reserved)
        if (replacement != null) return replacement
    }
    if (delta === 0) return

    // Locate an insertion or deletion across renames and digit changes. The token pass checks each change.
    const pattern = (line: string): string => line.replace(/\w+(?=\()|\b\d+\b/g, '#')
    while (start < shorter.length && (shorter[start] === longer[start] ||
        pattern(shorter[start]) === pattern(longer[start]))) start++
    return planSplice(data, before, after, start, start + Math.max(0, -delta), reserved)
}

function planSplice (
    data: CodeInfo, before: string[], after: string[], start: number, end: number, reserved: Set<string>
): StatementEdit | undefined {
    const delta = after.length - before.length
    const contains = (candidate: Scope): boolean => candidate.range[0] < start && end <= candidate.range[2]
    const enclosing: Scope[] = []
    let scopes = data.globalScope.functionScopes
    for (let owner = scopes.find(contains); owner != null; owner = scopes.find(contains)) {
        enclosing.push(owner)
        scopes = owner.nestedScopes
    }
    const scope = enclosing[enclosing.length - 1]
    // For a deletion, use the first retained statement as the anchor.
    const boundary = end + delta === start ? end : start
    if (scope == null || !atBoundary(scope, before, boundary, data.conditionalBlocks)) return

    const edit: StatementEdit = { scope, start, end, delta, definitions: [], references: [], calls: [], blocks: [], captures: new Map() }
    const oldNames = readStatements(before, start, end, enclosing, reserved)
    if (oldNames == null) return
    const newNames = readStatements(after, start, end + delta, enclosing, reserved, edit, oldNames)
    if (newNames == null) return
    if (!planCaptures(scope, before, after, start, end, oldNames, newNames, edit.captures)) return
    // Both the splice and the rebound captures order records by position.
    if (![scope, ...edit.captures.keys()].some(owner => hasGroupedNames(owner, before))) return edit
}

// Collect every target before classifying reads in this group.
function statementVariables (
    scope: Scope, lines: string[], first: number, end: number, reserved: Set<string>, locals: Set<string>
): Set<string> | undefined {
    const variables = new Set([...scope.inputArgs, ...scope.outputArgs])
    for (let line = first; line < end; line++) {
        const name = /^\s*([A-Za-z]\w*)\s*=/.exec(lines[line])?.[1]
        if (name == null || variables.has(name)) continue
        if (name.length > 63 || reserved.has(name)) return
        locals.add(name)
        variables.add(name)
    }
    return variables
}

// Only the new statements contribute records to the next parse.
function readStatements (
    lines: string[], first: number, end: number, enclosing: Scope[], reserved: Set<string>,
    edit?: StatementEdit, replaced?: Set<string>
): Set<string> | undefined {
    const locals = new Set<string>()
    if (first === end) return locals
    const scope = enclosing[enclosing.length - 1]
    const variables = statementVariables(scope, lines, first, end, reserved, locals)
    if (variables == null) return
    const canRead = (name: string): boolean => variables.has(name) ||
        scope.variableDefinitions.some(def => def.range[0] < first && def.name === name)

    let last = end - 1
    const condition = /^\s*if\s+([A-Za-z]\w*)\s*(?:[<>]=?|==|~=)\s*-?\d+\s*$/.exec(lines[first])
    if (condition != null) {
        if (!canRead(condition[1]) || !/^\s*end\s*$/.test(lines[last]) || last < first + 2) return
        const a = lines[first].indexOf('if')
        const b = lines[last].indexOf('end')
        edit?.blocks.push({
            range: [first, a, last, b + 3],
            startKeywordRange: [first, a, first, a + 2],
            endKeywordRange: [last, b, last, b + 3],
            middleKeywordRanges: []
        })
        edit?.references.push(identifier(first, lines[first], condition[1], a + 2))
        first++
        last--
    }

    for (let line = first; line <= last; line++) {
        const text = lines[line]
        const assign = /^\s*([A-Za-z]\w*)\s*=\s*(.*?)\s*;\s*$/.exec(text)
        if (assign == null || !variables.has(assign[1])) return
        const target = identifier(line, text, assign[1], 0)
        edit?.definitions.push(target)
        edit?.references.push(target)
        const rhs = assign[2]
        const offset = text.indexOf('=') + 1
        const call = /^([A-Za-z]\w{0,62})\(\s*([A-Za-z]\w*)\s*\)$/.exec(rhs)
        if (call != null) {
            const [, name, arg] = call
            if (!canRead(arg) || variables.has(name) || reserved.has(name) ||
                (replaced?.has(name) !== true && enclosing.some(s => s.variableDefinitions.some(ref => ref.name === name) ||
                    s.variableReferences.some(ref => ref.name === name)))) return
            edit?.calls.push({ ...identifier(line, text, name, offset), firstArgIdName: arg })
            edit?.references.push(identifier(line, text, arg, text.indexOf('(') + 1))
        } else {
            if (!/^(?:[A-Za-z]\w*|\d+)(?:\s*[-+*/]\s*(?:[A-Za-z]\w*|\d+))?$/.test(rhs)) return
            let col = offset
            for (const name of rhs.match(/[A-Za-z]\w*/g) ?? []) {
                if (!canRead(name)) return
                const ref = identifier(line, text, name, col)
                edit?.references.push(ref)
                col = ref.range[3]
            }
        }
    }
    return locals
}
