// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import FunctionScope, { identifier } from './FunctionScope'
import { canParse, prepareParser, Syntax, syntaxTree, unsupported } from './MatlabSyntax'
import Logger from '../../logging/Logger'

type ClassRecord = NonNullable<CodeInfo['globalScope']['classScope']>

function emptyRecord (source: string, folders: string[]): CodeInfo {
    if (folders[folders.length - 1] === 'private') folders.pop()
    const names: string[] = []
    while (folders[folders.length - 1]?.startsWith('+')) {
        const name = folders[folders.length - 1].slice(1)
        folders.pop()
        if (!/^[a-zA-Z]\w{0,62}$/.test(name)) throw unsupported
        names.unshift(name)
    }
    const row = source.split('\n').length - 1
    const column = source.length - 1 - source.lastIndexOf('\n')
    return {
        package: names.length > 0 ? [names.join('.')] : '',
        sections: [{ name: ['Section1'], range: [0, 0, row, column], isExplicit: false }],
        hasClassInfo: false,
        classReferences: [],
        globalScope: { variableDefinitions: [], variableReferences: [], globals: [], functionOrUnboundReferences: [], functionScopes: [] },
        conditionalBlocks: []
    }
}

/** Leave constructors, class-qualified references and typed properties to MATLAB. */
function classRecord (source: string, node: Syntax, data: CodeInfo): ClassRecord {
    if (node.last?.kind !== 'end') throw unsupported
    const declarationNameId = identifier(source, node.named[0])
    const result: ClassRecord = {
        declarationNameId,
        range: node.range,
        isPublic: true,
        baseClasses: [],
        propertiesBlocks: [],
        enumerationsBlocks: [],
        methodsBlocks: [],
        eventsBlocks: [],
        properties: [],
        enumerations: [],
        nestedScopes: []
    }
    data.classReferences.push(declarationNameId)
    for (const block of node.named.slice(1)) {
        if (block.kind === 'superclasses') {
            if (block.named.length !== 1) throw unsupported
            const base = block.named[0]
            const name = source.slice(base.start, base.end)
            if (!/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)*$/.test(name)) throw unsupported
            result.baseClasses.push({ name, range: base.range })
            data.classReferences.push(...result.baseClasses)
            continue
        }
        if (block.last?.kind !== 'end') throw unsupported
        const attributes = block.named[0]?.kind === 'attributes' ? block.named[0] : undefined
        const header = source.slice(block.start, (attributes ?? block.children[0]).end)
        if (header === 'properties (Constant)') {
            result.propertiesBlocks.push({ name: header, range: block.range })
            for (const property of block.named.slice(1)) {
                if (property.kind !== 'property' || property.named.length !== 2 ||
                    property.named[1].kind !== 'default_value') throw unsupported
                result.properties.push({ ...identifier(source, property.named[0]), isPublic: true })
            }
            continue
        }
        if (!/^methods(?: \((?:Test|TestClassSetup|TestMethodSetup|TestClassTeardown|TestMethodTeardown|Static)\))?$/.test(header)) throw unsupported
        result.methodsBlocks.push({ name: header, range: block.range })
        for (const method of block.named) {
            if (method === attributes) continue
            const fn = new FunctionScope(source, data.conditionalBlocks).analyze(method, true)
            fn.isStaticMethod = header === 'methods (Static)'
            result.nestedScopes.push(fn)
        }
    }
    // A mention in a property initializer or a trailing local function can also be a class reference.
    const body = source.slice((node.named[1]?.kind === 'superclasses' ? node.named[1] : node.named[0]).end)
    if (data.classReferences.some(c => body.includes(c.name))) throw unsupported
    return result
}

function project (source: string, file: string, tree: Syntax): CodeInfo {
    const folders = file.split(/[\\/]/)
    const expected = folders[folders.length - 1].slice(0, -2)
    folders.pop()
    const data = emptyRecord(source, folders)
    const nodes = tree.named
    const first = nodes[0]
    if (first?.kind === 'class_definition') {
        data.hasClassInfo = true
        data.globalScope.classScope = classRecord(source, first, data)
        if (data.globalScope.classScope.declarationNameId.name !== expected) throw unsupported
    }
    for (const node of nodes.slice(data.hasClassInfo ? 1 : 0)) {
        const fn = new FunctionScope(source, data.conditionalBlocks).analyze(node, node === first)
        if (node === first && fn.declarationNameId.name !== expected) throw unsupported
        data.globalScope.functionScopes.push(fn)
    }
    if (nodes.length === 0) throw unsupported
    // Nested functions can occur before a later block in the parent.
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
