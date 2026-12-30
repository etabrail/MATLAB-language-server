// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import { classScope } from './ClassScope'
import FunctionScope from './FunctionScope'
import { canParse, prepareParser, Syntax, syntaxTree, unsupported } from './MatlabSyntax'
import Logger from '../../logging/Logger'

/** The implicit section and the last explicit section have different end columns in R2026b. */
function sections (source: string, nodes: Syntax[]): CodeInfo['sections'] {
    const lines = source.split('\n')
    const last = lines.length - 1
    if (!/^[ \t]*%%/m.test(source)) {
        return [{ name: ['Section1'], range: [0, 0, last, lines[last].length], isExplicit: false }]
    }

    // Only accept headings at top-level statement boundaries.
    if (/^[ \t]*%\{/m.test(source)) throw unsupported
    const starts = new Set(nodes.map(n => n.range[0]))
    const result: CodeInfo['sections'] = []
    let from = 0
    let title = 'Section 1'
    let explicit = false
    for (let row = 0; row <= last; row++) {
        const line = lines[row]
        if (!/^[ \t]*%%/.test(line)) continue
        let next = row + 1
        while (next <= last && lines[next].trim() === '') next++
        if (!/^%%[ \t]+\S/.test(line) || !starts.has(next)) throw unsupported
        if (row > from) {
            result.push({ name: [title], range: [from, 0, row - 1, lines[row - 1].length], isExplicit: explicit })
        }
        title = line.slice(2).trim()
        from = row
        explicit = true
    }
    const column = lines[last] === '' ? lines[last - 1].length : lines[last].length
    result.push({ name: [title], range: [from, 0, last, column], isExplicit: true })
    return result
}

function project (source: string, file: string, tree: Syntax): CodeInfo {
    const nodes = tree.named
    const first = nodes[0]
    if (first == null) throw unsupported
    const folders = file.split(/[\\/]/)
    const filename = folders[folders.length - 1]
    folders.pop()
    const expected = filename.slice(0, -2)
    const packages = folders.filter(f => f.startsWith('+')).map(f => f.slice(1))
    if (packages.some(name => !/^[a-zA-Z]\w{0,62}$/.test(name))) throw unsupported
    const classFile = first.kind === 'class_definition'
    const classFolder = folders.length > 0 && folders[folders.length - 1].startsWith('@')
    const data: CodeInfo = {
        package: packages.length > 0 ? [packages.join('.')] : '',
        sections: sections(source, nodes),
        hasClassInfo: classFile || classFolder,
        classReferences: [],
        globalScope: { variableDefinitions: [], variableReferences: [], globals: [], functionOrUnboundReferences: [], functionScopes: [] },
        conditionalBlocks: []
    }
    if (classFolder) data.classDefFolder = file.slice(0, -filename.length - 1)

    const classes = classFile ? classScope(source, first, data) : undefined
    if (classFile && data.globalScope.classScope?.declarationNameId.name !== expected) throw unsupported
    const statements: Syntax[] = []
    for (const node of classFile ? nodes.slice(1) : nodes) {
        if (node.kind !== 'function_definition') {
            if (data.hasClassInfo) throw unsupported
            statements.push(node)
            continue
        }
        const primary = !classFile && data.globalScope.functionScopes.length === 0
        const fn = new FunctionScope(source, data, classes).analyze(node, primary)
        if (fn.declarationNameId.name !== expected) fn.isPublic = false
        data.globalScope.functionScopes.push(fn)
    }
    if (statements.length > 0) {
        Object.assign(data.globalScope, new FunctionScope(source, data).script(statements))
    }
    // MATLAB emits class uses in source order and nested blocks in closing order.
    data.classReferences.sort((a, b) => a.range[0] === b.range[0] ? a.range[1] - b.range[1] : a.range[0] - b.range[0])
    data.conditionalBlocks.sort((a, b) => a.range[2] === b.range[2] ? a.range[3] - b.range[3] : a.range[2] - b.range[2])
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
