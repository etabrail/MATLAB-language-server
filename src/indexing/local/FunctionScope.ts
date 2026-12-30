// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import { Syntax, unsupported } from './MatlabSyntax'

export type FunctionRecord = CodeInfo['globalScope']['functionScopes'][number]
type Identifier = FunctionRecord['variableDefinitions'][number]
type Reference = FunctionRecord['functionOrUnboundReferences'][number]
type NamedRange = FunctionRecord['declarationNameId']
type Blocks = CodeInfo['conditionalBlocks']

interface Read {
    reference: Reference
    firstArgument?: string
    variableOnly?: boolean
    handle?: boolean
}

export function identifier (source: string, node: Syntax): NamedRange {
    const name = source.slice(node.start, node.end)
    if (!['identifier', 'end_keyword', 'command_name'].includes(node.kind) || !/^[A-Za-z]\w{0,62}$/.test(name)) throw unsupported
    return { name, range: node.range }
}

/** Gather definitions before binding reads. A later assignment affects the entire scope. */
export default class FunctionScope {
    private readonly definitions: Identifier[] = []
    private readonly iterators: Identifier[] = []
    private readonly reads: Read[] = []
    private readonly exceptions = new Set<string>()
    private readonly nested: Syntax[] = []

    constructor (private readonly source: string, private readonly blocks: Blocks) {}

    analyze (node: Syntax, isPublic: boolean, outer: ReadonlySet<string> = new Set()): FunctionRecord {
        if (node.kind !== 'function_definition' || node.last?.kind !== 'end') throw unsupported
        // MATLAB includes the accessor prefix in the name. The grammar has a separate token for it.
        if (node.children.some(n => n.kind === 'get.' || n.kind === 'set.')) throw unsupported
        let declarationNameId: NamedRange | undefined
        let inputs: Syntax[] = []
        let outputs: Syntax[] = []
        let body: Syntax | undefined
        for (const part of node.named) {
            switch (part.kind) {
                case 'function_output':
                    outputs = part.named[0].kind === 'multioutput_variable' ? part.named[0].named : part.named
                    break
                case 'identifier':
                    declarationNameId = identifier(this.source, part)
                    break
                case 'function_arguments':
                    inputs = part.named
                    break
                case 'block':
                    body = part
                    break
                default: throw unsupported
            }
        }
        if (declarationNameId == null) throw unsupported
        const inputArgs = inputs.map(n => n.kind === 'ignored_argument' ? '' : identifier(this.source, n).name)
        const outputArgs = outputs.map(n => identifier(this.source, n).name)
        inputs = inputs.filter(n => n.kind !== 'ignored_argument')
        for (const arg of [...inputs, ...outputs]) this.definitions.push(this.reference([arg]))
        for (const arg of [...outputs, ...inputs]) this.reads.push({ reference: this.reference([arg]) })

        if (body != null) this.visit(body)
        this.definitions.push(...this.iterators)
        const variables = new Set(outer)
        for (const name of this.exceptions) variables.add(name)
        for (const def of this.definitions) {
            const base = def.components[0].name
            if (outer.has(base)) throw unsupported
            variables.add(base)
        }

        const variableReferences: Identifier[] = []
        const functionOrUnboundReferences: Reference[] = []
        for (const { reference, firstArgument, variableOnly, handle } of this.reads) {
            if (variables.has(reference.components[0].name)) {
                if (handle === true) throw unsupported
                variableReferences.push(reference)
            } else {
                if (variableOnly === true) throw unsupported
                if (firstArgument != null && variables.has(firstArgument)) reference.firstArgIdName = firstArgument
                functionOrUnboundReferences.push(reference)
            }
        }
        const nestedScopes = this.nested.map(n => new FunctionScope(this.source, this.blocks).analyze(n, false, variables))
        return {
            declarationNameId,
            range: node.range,
            isPublic,
            isConstructor: false,
            isStaticMethod: false,
            isPrototype: false,
            inputArgs,
            outputArgs,
            variableDefinitions: this.definitions,
            variableReferences,
            functionOrUnboundReferences,
            argumentsBlocks: [],
            globals: [],
            nestedScopes
        }
    }

    private reference (path: Syntax[]): Identifier {
        const components = path.map(n => identifier(this.source, n))
        const first = components[0].range
        const last = components[components.length - 1].range
        if (first[0] !== last[2]) throw unsupported
        return {
            name: components.map(c => c.name).join('.'),
            components,
            range: [first[0], first[1], last[2], last[3]]
        }
    }

    private record (node: Syntax, target?: Identifier[]): void {
        const path = node.kind === 'field_expression' ? [...node.named] : [node]
        // MATLAB ends an identifier at the first index. Later field
        // names are not reads, but the arguments to later indices are.
        const indexed = path.findIndex(n => n.kind === 'function_call')
        const suffix = indexed >= 0 ? path.splice(indexed + 1) : []
        const last = path[path.length - 1]
        if (last.kind === 'indirect_access' && path.length > 1) {
            const reference = this.reference(path.slice(0, -1))
            target?.push(reference)
            this.reads.push({ reference })
            last.named.forEach(n => this.visit(n))
            return
        }

        let args: Syntax | undefined
        let delimiter: string | undefined
        if (last.kind === 'function_call') {
            const [callee, open, values] = last.children
            delimiter = open.kind
            if (delimiter !== '(' && delimiter !== '{') throw unsupported
            if (callee.kind === 'function_call' && delimiter === '{' && callee.children[1].kind === '{' &&
                path.length === 1 && suffix.length === 0 && target == null) {
                this.visit(callee)
                if (values.kind === 'arguments') this.visit(values)
                return
            }
            path[path.length - 1] = callee
            if (values.kind === 'arguments') args = values
        }
        const reference = this.reference(path)
        target?.push(reference)
        const first = args?.named[0]
        const simple = path.length === 1 && first?.kind === 'identifier' && delimiter === '(' && args?.children[1]?.kind !== '='
        // MATLAB treats a bare colon as evidence for a variable throughout this scope.
        const colon = path.length === 1 && args?.named.some(n => n.kind === 'spread_operator') === true
        this.reads.push({
            reference,
            firstArgument: simple ? this.source.slice(first.start, first.end) : undefined,
            variableOnly: colon || delimiter === '{'
        })
        if (args != null) this.visit(args)
        for (const field of suffix) {
            if (field.kind === 'identifier') continue
            if (field.kind !== 'function_call' || field.named[0].kind !== 'identifier') throw unsupported
            if (field.named[1] != null) this.visit(field.named[1])
        }
    }

    private visit (node: Syntax): void {
        const parts = node.named
        switch (node.kind) {
            case 'string': case 'number': case 'spread_operator':
            case 'return_statement': case 'continue_statement': case 'break_statement':
                return
            case 'identifier': case 'function_call': case 'field_expression': case 'end_keyword':
                this.record(node)
                return
            case 'function_definition':
                this.nested.push(node)
                return
            case 'assignment': case 'iterator': {
                if (parts.length !== 2) throw unsupported
                const [lhs, rhs] = parts
                const targets = lhs.kind === 'multioutput_variable' ? lhs.named : [lhs]
                for (const item of targets) {
                    if (item.kind !== 'ignored_argument') this.record(item, node.kind === 'iterator' ? this.iterators : this.definitions)
                }
                this.visit(rhs)
                return
            }
            case 'if_statement': case 'for_statement': case 'while_statement': case 'try_statement': {
                const start = node.children[0]
                const end = node.last
                if (end?.kind !== 'end' || !['if', 'for', 'while', 'try'].includes(start.kind)) throw unsupported
                const middleKeywordRanges = parts.filter(n => ['else_clause', 'elseif_clause', 'catch_clause'].includes(n.kind)).map(n => n.children[0].range)
                parts.forEach(n => this.visit(n))
                this.blocks.push({ range: node.range, startKeywordRange: start.range, endKeywordRange: end.range, middleKeywordRanges })
                return
            }
            case 'catch_clause':
                if (parts[0]?.kind === 'identifier') {
                    // The grammar also accepts a name from a later line, which MATLAB reads as a statement.
                    if (parts[0].range[0] !== node.range[0]) throw unsupported
                    // The exception is a bound read, not an assignment in the definition list.
                    this.exceptions.add(identifier(this.source, parts[0]).name)
                }
                break
            case 'arguments':
                // A name before '=' labels the argument. Only its value can contain references.
                for (let i = 0; i < node.children.length; i++) {
                    const arg = node.children[i]
                    if (arg.kind !== ',' && arg.kind !== '=' && node.children[i + 1]?.kind !== '=') this.visit(arg)
                }
                return
            case 'handle_operator':
                if (parts.length === 0 || parts.some(n => n.kind !== 'identifier')) throw unsupported
                this.reads.push({ reference: this.reference(parts), handle: true })
                return
            case 'lambda':
                // A zero-argument closure has no additional binding scope in the index.
                if (this.source.slice(node.start, parts[0].start).trim() !== '@()') throw unsupported
                break
            case 'command':
                if (!['clear', 'import', 'rehash'].includes(this.source.slice(parts[0].start, parts[0].end))) throw unsupported
                this.record(parts[0])
                return
            case 'block': case 'else_clause': case 'elseif_clause': case 'range':
            case 'matrix': case 'row': case 'cell': case 'parenthesis': case '_expression':
            case 'binary_operator': case 'unary_operator': case 'comparison_operator':
            case 'boolean_operator': case 'not_operator': case 'postfix_operator':
                break
            default: throw unsupported
        }
        parts.forEach(n => this.visit(n))
    }
}
