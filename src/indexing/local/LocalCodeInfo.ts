// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import { classScope } from './ClassScope'
import FunctionScope from './FunctionScope'
import { canParse, CLAUSES, prepareParser, Syntax, SyntaxTree, syntaxTree, unsupported } from './MatlabSyntax'
import Logger from '../../logging/Logger'

/** Build sections per lexical region. A nested heading never terminates its parent's section. */
function sections (source: string, tree: SyntaxTree, data: CodeInfo): CodeInfo['sections'] {
    const lines = source.split('\n')
    const last = lines.length - 1
    const headings = new Map<number, string>()
    for (const [row, line] of lines.entries()) {
        const match = /^[ \t]*%%(?:[ \t]+(.*))?$/.exec(line)
        if (match != null && !tree.commentedLines.has(row)) headings.set(row, match[1]?.trim() ?? '')
    }
    const wholeFile: CodeInfo['sections'][number] = { name: ['Section1'], range: [0, 0, last, lines[last].length], isExplicit: false }
    if (headings.size === 0) return [wholeFile]

    const root = { from: 0, to: last, headings: [] as number[] }
    const owners = new Map([...headings.keys()].map(row => [row, root]))
    const sections: CodeInfo['sections'] = []
    const regions = [root]
    const functionEnds = new Map(data.globalScope.functionScopes.map(fn => [fn.range[0], fn.range[2]]))

    function region (header: number, to: number): void {
        while (header < to && tree.continuations.has(header)) header++
        const part = { from: header + 1, to, headings: [] as number[] }
        for (let row = part.from; row <= part.to; row++) {
            if (owners.has(row)) owners.set(row, part)
        }
        regions.push(part)
    }

    function walk (node: Syntax): void {
        const start = node.range[0]
        const stop = node.range[2]
        if (node.kind === 'matrix' || node.kind === 'cell') {
            for (let row = start + 1; row < stop; row++) owners.delete(row)
            return
        }
        if (node.last?.kind === 'end' && start < stop) {
            let header = start
            for (const clause of node.named) {
                if (!CLAUSES.has(clause.kind)) continue
                region(header, clause.range[0] - 1)
                header = clause.range[0]
            }
            region(header, stop - 1)
        } else if (node.kind === 'function_definition') {
            const end = functionEnds.get(start)
            if (end == null) throw unsupported
            region(start, end)
        }
        for (const n of node.named) walk(n)
    }
    tree.root.named.forEach(walk)
    let unnamed = 0
    for (const [row, owner] of owners) {
        if (headings.get(row) === '') headings.set(row, 'Section ' + String(++unnamed))
        owner.headings.push(row)
    }
    for (const region of regions) {
        if (region.headings.length === 0) {
            if (region === root) sections.push(wholeFile)
            continue
        }
        const starts = region.headings
        if (starts[0] !== region.from) starts.unshift(region.from)
        for (const [k, row] of starts.entries()) {
            const to = k + 1 === starts.length ? region.to : starts[k + 1] - 1
            // A document heading can extend an implicit function's last section through the final newline.
            if (region !== root && root.headings.length > 0 && to === last - 1 && lines[last] === '') throw unsupported
            const column = to === last && lines[last] === '' ? lines[last - 1].length : lines[to].length
            sections.push({ name: [headings.get(row) ?? 'Section 1'], range: [row, 0, to, column], isExplicit: headings.has(row) })
        }
    }
    return sections.sort((a, b) => a.range[0] - b.range[0])
}

function project (source: string, file: string, tree: SyntaxTree): CodeInfo {
    const nodes = tree.root.named
    const first = nodes[0]
    if (first == null && tree.commentedLines.size === 0) throw unsupported
    const folders = file.split(/[\\/]/)
    const filename = folders[folders.length - 1]
    folders.pop()
    const expected = filename.slice(0, -2)
    const packages = folders.filter(f => f.startsWith('+')).map(f => f.slice(1))
    if (packages.some(name => !/^[a-zA-Z]\w{0,62}$/.test(name))) throw unsupported
    const classFile = first?.kind === 'class_definition'
    const classFolder = folders.length > 0 && folders[folders.length - 1].startsWith('@')
    const data: CodeInfo = {
        package: packages.length > 0 ? [packages.join('.')] : '',
        sections: [],
        hasClassInfo: classFile || classFolder,
        classReferences: [],
        globalScope: { variableDefinitions: [], variableReferences: [], globals: [], functionOrUnboundReferences: [], functionScopes: [] },
        conditionalBlocks: tree.conditionalBlocks
    }
    if (classFolder) data.classDefFolder = file.slice(0, -filename.length - 1)

    const classes = classFile ? classScope(source, first, data, tree.superclasses) : undefined
    if (classFile && data.globalScope.classScope?.declarationNameId.name !== expected) throw unsupported
    const statements: Syntax[] = []
    let explicitEnd: boolean | undefined
    for (const node of classFile ? nodes.slice(1) : nodes) {
        if (node.kind !== 'function_definition') {
            if (data.hasClassInfo) throw unsupported
            statements.push(node)
            continue
        }
        const explicit = node.last?.kind === 'end'
        explicitEnd ??= explicit
        if (explicitEnd !== explicit) throw unsupported
        const primary = !classFile && data.globalScope.functionScopes.length === 0
        const fn = new FunctionScope(source, data, classes).analyze(node, primary)
        if (fn.declarationNameId.name !== expected) fn.isPublic = false
        data.globalScope.functionScopes.push(fn)
    }
    data.sections = sections(source, tree, data)
    if (statements.length > 0) {
        if (explicitEnd === false) throw unsupported
        Object.assign(data.globalScope, new FunctionScope(source, data).script(statements))
    }
    // MATLAB emits class uses in source order.
    data.classReferences.sort((a, b) => a.range[0] === b.range[0] ? a.range[1] - b.range[1] : a.range[0] - b.range[0])
    return data
}

/** Return a complete raw record or let the existing document handler own the entire request. */
export default async function localCodeInfo (source: string, file: string): Promise<CodeInfo | undefined> {
    if (!canParse(source, file)) return
    const parser = await prepareParser()
    if (parser == null) return
    try {
        return project(source, file, syntaxTree(parser, source))
    } catch (err) {
        if (err !== unsupported) {
            parser.reset()
            Logger.warn('Local parse failed. Using MATLAB. ' + String(err))
        }
    }
}
