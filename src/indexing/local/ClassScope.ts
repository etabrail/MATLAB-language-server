// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import FunctionScope, { type ClassContext, identifier, typeName } from './FunctionScope'
import { Syntax, unsupported } from './MatlabSyntax'

type ClassRecord = NonNullable<CodeInfo['globalScope']['classScope']>

interface MemberBlock {
    members: Syntax[]
    isStatic: boolean
    isPublic: boolean
}

/** The grammar splits an overload of the indexing keyword across three sibling nodes. */
function * methodDeclarations (source: string, members: Syntax[]): Iterable<Syntax> {
    for (let i = 0; i < members.length; i++) {
        const output = members[i]
        if (output.kind !== 'function_signature' || output.last?.kind !== '=') {
            yield output
            continue
        }
        const name = members[i + 1]
        const inputs = members[i + 2]
        if (name?.kind !== 'identifier' || source.slice(name.start, name.end) !== 'end' ||
            inputs?.kind !== 'function_signature' || inputs.children[0].kind !== '(' || inputs.last?.kind !== ')' ||
            output.range[0] !== inputs.range[2] || output.named.length !== 1 || output.named[0].kind !== 'identifier') throw unsupported
        const result = new Syntax('function_output', output.range, output.start, output.end)
        result.named.push(...output.named)
        const args = new Syntax('function_arguments', inputs.range, inputs.start, inputs.end)
        args.named.push(...inputs.named)
        const signature = new Syntax('function_signature', [output.range[0], output.range[1], inputs.range[2], inputs.range[3]], output.start, inputs.end)
        signature.named.push(result, name, args)
        yield signature
        i += 2
    }
}

function memberBlock (source: string, block: Syntax, record: ClassRecord): MemberBlock {
    if (block.last?.kind !== 'end') throw unsupported
    const attributes = block.named[0]?.kind === 'attributes' ? block.named[0] : undefined
    // The index stores the first physical line, including separators and trailing comments.
    const lineEnd = source.indexOf('\n', block.start)
    const line = source.slice(block.start, lineEnd < 0 ? source.length : lineEnd)
    const header = { name: line.trimEnd(), range: block.range }
    let isPublic = true
    let isStatic = false
    // Only visibility and static dispatch contribute to the raw record.
    for (const attr of attributes?.named ?? []) {
        const [name, value] = attr.named
        const key = source.slice(name.start, name.end)
        const text = value == null ? 'true' : source.slice(value.start, value.end)
        if ((key === 'Access' || key === 'GetAccess') && /^(?:private|'private'|"private")$/.test(text)) isPublic = false
        if (key === 'Static') isStatic = text === 'true'
    }
    const members = attributes == null ? block.named : block.named.slice(1)
    switch (block.kind) {
        case 'methods':
            record.methodsBlocks.push(header)
            break
        case 'properties':
            record.propertiesBlocks.push(header)
            break
        case 'enumeration':
            record.enumerationsBlocks.push(header)
            break
        case 'events':
            if (members.some(n => n.kind !== 'identifier')) throw unsupported
            record.eventsBlocks.push(header)
            break
        default: throw unsupported
    }
    return { members, isStatic, isPublic }
}

/** Collect all type names before resolving any method or property initializer. */
export function classScope (source: string, node: Syntax, data: CodeInfo, superclasses: ReadonlySet<string>): ClassContext {
    if (node.last?.kind !== 'end') throw unsupported
    const attributes = node.named[0].kind === 'attributes' ? node.named[0] : undefined
    const start = attributes == null ? 0 : 1
    const declaration = node.named[start]
    const declarationNameId = identifier(source, declaration)
    const record: ClassRecord = {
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
    data.globalScope.classScope = record
    const references = data.classReferences
    references.push(declarationNameId)
    const methods: MemberBlock[] = []
    const initializers: Syntax[] = []
    for (const block of node.named.slice(start + 1)) {
        if (block.kind === 'superclasses') {
            for (const base of block.named) record.baseClasses.push(typeName(source, base))
            references.push(...record.baseClasses)
            continue
        }
        const group = memberBlock(source, block, record)
        if (block.kind === 'events') continue
        if (block.kind === 'methods') {
            methods.push(group)
            continue
        }
        for (const item of group.members) {
            const member = { ...identifier(source, item.named[0]), isPublic: group.isPublic }
            if (item.kind === 'enum') {
                initializers.push(...item.named.slice(1))
                record.enumerations.push(member)
                continue
            }
            if (item.kind !== 'property') throw unsupported
            record.properties.push(member)
            for (const part of item.named.slice(1)) {
                if (part.kind === 'identifier' || part.kind === 'property_name') {
                    references.push(typeName(source, part))
                } else if (part.kind === 'default_value' || part.kind === 'validation_functions') initializers.push(part)
                else if (part.kind !== 'dimensions') throw unsupported
            }
        }
    }

    const declarations = new Map<string, Syntax['range']>()
    for (const ref of references) {
        if (!declarations.has(ref.name)) declarations.set(ref.name, ref.range)
    }
    const names = new Set(declarations.keys())
    // Dispatch in another method can supply a superclass absent from the header.
    for (const name of superclasses) names.add(name)
    const count = references.length
    new FunctionScope(source, data, { names }).initializers(initializers)
    // A use before the first declaration can make subsequent method bindings ambiguous.
    const ambiguous = new Set<string>()
    for (const use of references.slice(count)) {
        const first = declarations.get(use.name)
        if (first == null || first[0] > use.range[0] ||
            (first[0] === use.range[0] && first[1] > use.range[1])) ambiguous.add(use.name)
    }
    const context = { names, ambiguous }
    for (const group of methods) {
        for (const method of methodDeclarations(source, group.members)) {
            const fn = new FunctionScope(source, data, context).analyze(method, group.isPublic)
            fn.isStaticMethod = group.isStatic
            fn.isConstructor = fn.declarationNameId.name === declarationNameId.name
            record.nestedScopes.push(fn)
        }
    }
    return context
}
