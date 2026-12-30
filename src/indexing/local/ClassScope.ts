// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import FunctionScope, { type ClassContext, identifier, typeName } from './FunctionScope'
import { type Syntax, unsupported } from './MatlabSyntax'

type ClassRecord = NonNullable<CodeInfo['globalScope']['classScope']>

const classFlag = /^(?:Hidden|Abstract|Sealed|CaseInsensitiveProperties|TruncatedProperties|ConstructOnLoad|HandleCompatible)(?:=(?:true|false))?$/
const propertyFlag = /^(?:Constant|TestParameter|Hidden|Abstract|Dependent|SetAccess=immutable|(?:Access|GetAccess|SetAccess)=(?:private|public|protected))$/
const methodFlag = /^(?:Test|TestClassSetup|TestMethodSetup|TestClassTeardown|TestMethodTeardown|Static|Hidden|Abstract|Sealed|Access=(?:private|public|protected))$/

interface MemberBlock {
    members: Syntax[]
    flags: string[]
    isPublic: boolean
}

function memberFlag (source: string, attribute: Syntax): string {
    const [name, value] = attribute.named
    // The index records only the public flag. MATLAB marks class lists as public.
    if (source.slice(name.start, name.end) === 'Access' && (value?.kind === 'cell' || value?.kind === 'metaclass_operator')) {
        return 'Access=public'
    }
    return source.slice(attribute.start, attribute.end).replace(/\s/g, '')
        .replace(/=true$/, '').replace(/='(private|protected|public)'$/, '=$1')
}

function memberBlock (source: string, block: Syntax, record: ClassRecord): MemberBlock {
    if (block.last?.kind !== 'end') throw unsupported
    const attributes = block.named[0]?.kind === 'attributes' ? block.named[0] : undefined
    const end = (attributes ?? block.children[0]).end
    if (/^[ \t]*%/.test(source.slice(end))) throw unsupported
    const header = { name: source.slice(block.start, end).split('\n', 1)[0], range: block.range }
    const flags = attributes?.named.map(n => memberFlag(source, n)) ?? []
    const isPublic = !flags.includes('Access=private') && !flags.includes('GetAccess=private')
    const members = attributes == null ? block.named : block.named.slice(1)
    switch (block.kind) {
        case 'methods':
            if (flags.some(f => !methodFlag.test(f))) throw unsupported
            record.methodsBlocks.push(header)
            break
        case 'properties':
            if (flags.some(f => !propertyFlag.test(f))) throw unsupported
            record.propertiesBlocks.push(header)
            break
        case 'enumeration':
            if (flags.length > 0) throw unsupported
            record.enumerationsBlocks.push(header)
            break
        case 'events':
            if (flags.length > 0 || members.some(n => n.kind !== 'identifier')) throw unsupported
            record.eventsBlocks.push(header)
            break
        default: throw unsupported
    }
    return { members, flags, isPublic }
}

/** Collect all type names before resolving any method or property initializer. */
export function classScope (source: string, node: Syntax, data: CodeInfo): ClassContext {
    if (node.last?.kind !== 'end') throw unsupported
    const attributes = node.named[0].kind === 'attributes' ? node.named[0] : undefined
    if (attributes?.named.some(n => !classFlag.test(source.slice(n.start, n.end).replace(/\s/g, ''))) === true) throw unsupported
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
                for (const value of item.named.slice(1)) {
                    if (value.kind === 'number' || value.kind === 'string') continue
                    if (value.kind !== 'unary_operator' || value.named[0].kind !== 'number') throw unsupported
                }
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

    const names = new Set(references.map(ref => ref.name))
    for (const value of initializers) {
        const expression = source.slice(value.start, value.end)
        for (const name of names) {
            if (expression.includes(name)) throw unsupported
        }
    }
    // Only an actual use of the unqualified class name can conflict with an import.
    const ambiguousName = data.package !== '' && /\bimport\s/.test(source) ? declarationNameId.name : undefined
    const context = { names, ambiguousName }
    for (const group of methods) {
        for (const method of group.members) {
            const fn = new FunctionScope(source, data, context).analyze(method, group.isPublic)
            fn.isStaticMethod = group.flags.includes('Static')
            fn.isConstructor = fn.declarationNameId.name === declarationNameId.name
            record.nestedScopes.push(fn)
        }
    }
    return context
}
