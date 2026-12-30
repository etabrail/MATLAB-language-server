// Copyright 2026 The MathWorks, Inc.

import type { CodeInfo } from '../FileInfoIndex'
import { Syntax, unsupported } from './MatlabSyntax'

export type FunctionRecord = CodeInfo['globalScope']['functionScopes'][number]
type Identifier = FunctionRecord['variableDefinitions'][number]
type Reference = FunctionRecord['functionOrUnboundReferences'][number]
type NamedRange = FunctionRecord['declarationNameId']
type Bindings = Pick<FunctionRecord, 'variableDefinitions' | 'variableReferences' | 'functionOrUnboundReferences' | 'globals' | 'nestedScopes'>

export interface ClassContext {
    names: ReadonlySet<string>
    ambiguousName?: string
}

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

export function typeName (source: string, node: Syntax): NamedRange {
    const name = source.slice(node.start, node.end)
    if (!/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)*$/.test(name)) throw unsupported
    return { name, range: node.range }
}

/** Gather definitions before binding reads. A later assignment affects the entire scope. */
export default class FunctionScope {
    private readonly definitions: Identifier[] = []
    private readonly iterators: Identifier[] = []
    private readonly reads: Read[] = []
    private readonly exceptions = new Set<string>()
    private readonly nested: Syntax[] = []
    private readonly declarations: Identifier[] = []
    private readonly globals: string[] = []
    private readonly types: Set<string>
    private inArguments = false
    private lambdaParameters = new Set<string>()

    constructor (
        private readonly source: string,
        private readonly data: CodeInfo,
        private readonly classes?: ClassContext,
        outerTypes = classes?.names
    ) {
        this.types = new Set(outerTypes)
    }

    analyze (node: Syntax, isPublic: boolean, outer: ReadonlySet<string> = new Set()): FunctionRecord {
        const isPrototype = node.kind === 'function_signature' && this.classes != null
        if (!isPrototype && (node.kind !== 'function_definition' || node.last?.kind !== 'end')) throw unsupported
        let declarationNameId: NamedRange | undefined
        let inputs: Syntax[] = []
        let outputs: Syntax[] = []
        let body: Syntax | undefined
        let validation: Syntax | undefined
        for (const part of node.named) {
            switch (part.kind) {
                case 'function_output':
                    outputs = part.named[0].kind === 'multioutput_variable' ? part.named[0].named : part.named
                    break
                case 'identifier':
                    declarationNameId = this.declaration(node, part)
                    break
                case 'function_arguments':
                    inputs = part.named
                    break
                case 'arguments_statement':
                    if (validation != null) throw unsupported
                    validation = part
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

        const argumentsBlocks = validation == null ? [] : [this.inputBlock(validation, inputArgs)]
        if (body != null) this.visit(body)
        return {
            declarationNameId,
            // A prototype starts at its first output, inside any output brackets.
            range: isPrototype && outputs.length > 0
                ? [outputs[0].range[0], outputs[0].range[1], node.range[2], node.range[3]]
                : node.range,
            isPublic,
            isConstructor: false,
            isStaticMethod: false,
            isPrototype,
            inputArgs,
            outputArgs,
            argumentsBlocks,
            ...this.bind(outer)
        }
    }

    /** Input declarations precede the signature in definitions but follow it in reads. */
    private inputBlock (block: Syntax, inputs: string[]): FunctionRecord['argumentsBlocks'][number] {
        // The grammar can include a trailing newline in the block range.
        const end = block.children.find(n => n.kind === 'end')
        if (end == null || block.named.length !== inputs.length) throw unsupported
        this.inArguments = true
        for (const [i, input] of block.named.entries()) {
            if (input.kind !== 'property') throw unsupported
            const [key, ...parts] = input.named
            const arg = key.kind === 'property_name' ? key.named[0] : key
            if (arg.kind !== 'identifier' || identifier(this.source, arg).name !== inputs[i]) throw unsupported
            this.record(arg, this.declarations)
            for (const part of parts) {
                if (part.kind === 'dimensions') continue
                if (part.kind === 'identifier' || part.kind === 'property_name') {
                    const type = typeName(this.source, part)
                    this.types.add(type.name)
                    this.data.classReferences.push(type)
                } else if (part.kind === 'validation_functions' || part.kind === 'default_value') {
                    part.named.forEach(n => this.visit(n))
                } else throw unsupported
            }
        }
        this.inArguments = false
        return { range: [block.range[0], block.range[1], end.range[2], end.range[3]] }
    }

    private declaration (node: Syntax, part: Syntax): NamedRange {
        if (this.classes == null) return identifier(this.source, part)
        const name = this.source.slice(part.start, part.end)
        // R2026b allows long names for test methods.
        if (!/^[A-Za-z]\w{0,2047}$/.test(name)) throw unsupported
        // MATLAB includes the accessor prefix in both the name and its selection range.
        const prefix = node.children.find(n => n.kind === 'get.' || n.kind === 'set.')
        if (prefix == null) return { name, range: part.range }
        if (prefix.end !== part.start) throw unsupported
        return { name: prefix.kind + name, range: [prefix.range[0], prefix.range[1], part.range[2], part.range[3]] }
    }

    script (nodes: Syntax[]): Omit<CodeInfo['globalScope'], 'functionScopes'> {
        nodes.forEach(n => this.visit(n))
        const { nestedScopes, ...bindings } = this.bind(new Set())
        if (nestedScopes.length > 0) throw unsupported
        return bindings
    }

    private bind (outer: ReadonlySet<string>): Bindings {
        this.definitions.unshift(...this.declarations)
        this.definitions.push(...this.iterators)
        const variables = new Set(outer)
        for (const name of this.exceptions) variables.add(name)
        for (const def of this.definitions) {
            const base = def.components[0].name
            variables.add(base)
        }

        const variableReferences: Identifier[] = []
        const functionOrUnboundReferences: Reference[] = []
        for (const { reference, firstArgument, variableOnly, handle } of this.reads) {
            const first = reference.components[0]
            if (variables.has(first.name)) {
                if (handle === true) throw unsupported
                variableReferences.push(reference)
            } else if (this.types.has(first.name)) {
                if (this.classes?.ambiguousName === first.name) throw unsupported
                this.data.classReferences.push(first)
            } else {
                if (variableOnly === true) throw unsupported
                if (firstArgument != null && (variables.has(firstArgument) || this.types.has(firstArgument))) {
                    reference.firstArgIdName = firstArgument
                }
                functionOrUnboundReferences.push(reference)
            }
        }
        const nestedScopes = this.nested.map(n =>
            new FunctionScope(this.source, this.data, this.classes, this.types).analyze(n, false, variables))
        return { variableDefinitions: this.definitions, variableReferences, functionOrUnboundReferences, globals: this.globals, nestedScopes }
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
            if (!this.lambdaParameters.has(reference.components[0].name)) this.reads.push({ reference })
            last.named.forEach(n => this.visit(n))
            return
        }

        let args: Syntax | undefined
        let delimiter: string | undefined
        if (last.kind === 'function_call') {
            const [callee, open, values] = last.children
            delimiter = open.kind
            if (delimiter === '@' && values.kind === 'superclass' && this.classes != null) {
                // A method can dispatch to an indirect superclass absent from the class header.
                if (path.length !== 1 || suffix.length > 0 || target != null) throw unsupported
                this.data.classReferences.push(typeName(this.source, values))
                this.record(callee)
                if (last.named[2] != null) this.visit(last.named[2])
                return
            }
            if (delimiter !== '(' && delimiter !== '{') throw unsupported
            if (callee.kind === 'field_expression' && callee.named[callee.named.length - 1]?.kind === 'indirect_access' &&
                path.length === 1 && suffix.length === 0) {
                this.record(callee, target)
                if (values.kind === 'arguments') this.visit(values)
                return
            }
            if (callee.kind === 'function_call' && callee.children[1].kind === '{' &&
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
        // MATLAB omits firstArgIdName for calls inside validators and defaults.
        const simple = !this.inArguments && path.length === 1 && first?.kind === 'identifier' &&
            delimiter === '(' && args?.children[1]?.kind !== '='
        // MATLAB treats a bare colon as evidence for a variable throughout this scope.
        const colon = path.length === 1 && args?.named.some(n => n.kind === 'spread_operator') === true
        const firstName = simple ? this.source.slice(first.start, first.end) : undefined
        if (!this.lambdaParameters.has(reference.components[0].name)) {
            this.reads.push({
                reference,
                firstArgument: firstName != null && !this.lambdaParameters.has(firstName) ? firstName : undefined,
                variableOnly: colon || delimiter === '{'
            })
        }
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
            case 'global_operator': case 'persistent_operator':
                for (const item of parts) {
                    const reference = this.reference([item])
                    if (node.kind === 'global_operator') this.globals.push(reference.name)
                    this.declarations.push(reference)
                    this.reads.push({ reference })
                }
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
            case 'if_statement': case 'for_statement': case 'while_statement': case 'try_statement': case 'switch_statement': {
                const start = node.children[0]
                const end = node.last
                if (end?.kind !== 'end' || !['if', 'for', 'parfor', 'while', 'try', 'switch'].includes(start.kind)) throw unsupported
                const middleKeywordRanges = parts.filter(n =>
                    ['else_clause', 'elseif_clause', 'catch_clause', 'case_clause', 'otherwise_clause'].includes(n.kind)
                ).map(n => n.children[0].range)
                parts.forEach(n => this.visit(n))
                this.data.conditionalBlocks.push({ range: node.range, startKeywordRange: start.range, endKeywordRange: end.range, middleKeywordRanges })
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
            case 'lambda': {
                // Only free variables of an anonymous function belong to this scope.
                const outer = this.lambdaParameters
                this.lambdaParameters = new Set(outer)
                if (parts.length === 2 && parts[0].kind === 'arguments') {
                    for (const arg of parts[0].named) this.lambdaParameters.add(identifier(this.source, arg).name)
                } else if (parts.length !== 1) throw unsupported
                this.visit(parts[parts.length - 1])
                this.lambdaParameters = outer
                return
            }
            case 'command':
                if (parts.length > 1 && !['clear', 'import', 'rehash'].includes(this.source.slice(parts[0].start, parts[0].end))) throw unsupported
                this.record(parts[0])
                return
            case 'block': case 'else_clause': case 'elseif_clause': case 'case_clause': case 'otherwise_clause': case 'range':
            case 'matrix': case 'row': case 'cell': case 'parenthesis': case '_expression':
            case 'binary_operator': case 'unary_operator': case 'comparison_operator':
            case 'boolean_operator': case 'not_operator': case 'postfix_operator':
                break
            default: throw unsupported
        }
        parts.forEach(n => this.visit(n))
    }
}
