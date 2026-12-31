// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import type { BoundScopeFieldIR, FieldExpr, KeyLiteralItem } from './FieldIR'
import {
    collectWrittenVarsInStmts,
    isTrackableLocalVar,
    isValidMatlabFieldName,
    parseStaticRowStringArrayLiterals,
    parseStringArrayOrCellstrLiterals
} from './FieldPathExtractor'

type Call = Extract<FieldExpr, { kind: 'call' }>
type Names = readonly string[]
interface Fallback { name: string, slot: number, cell?: boolean }
interface Value { scope: BoundScopeFieldIR, expr: FieldExpr }

/** Follow a selector only through reaching definitions and resolved calls.
 * A missing argument or an open branch leaves the selector unresolved. */
export class FieldSelectorDomains {
    private readonly inputs = new Map<BoundScopeFieldIR, Array<{ scope: BoundScopeFieldIR, call: Call }>>()
    private readonly callFirstCslSlot = new WeakMap<Call, number>()
    private readonly definitions = new WeakMap<FieldExpr, FieldExpr>()
    private readonly forLoopIterExprs = new WeakSet<FieldExpr>()
    private readonly records = new WeakMap<FieldExpr, Map<string, FieldExpr>>()
    private readonly writes = new WeakMap<BoundScopeFieldIR, Set<string>>()
    private readonly cache = new WeakMap<FieldExpr, Names | null>()
    private readonly escapedHandles = new Set<BoundScopeFieldIR>()
    private hasDynamicCall = false

    constructor (private readonly calls: FieldCallAnalysis) {}

    private recordEdge (
        scope: BoundScopeFieldIR,
        target: BoundScopeFieldIR,
        call: Call,
        locals?: ReadonlyMap<string, FieldExpr>
    ): void {
        const edges = this.inputs.get(target) ?? []
        edges.push({ scope, call })
        this.inputs.set(target, edges)
        const firstCsl = call.args.findIndex(a => mayExpandAsCslArg(a, locals))
        if (firstCsl >= 0) {
            this.callFirstCslSlot.set(call, firstCsl)
        }
    }

    observe (
        scope: BoundScopeFieldIR, expr: FieldExpr, locals: ReadonlyMap<string, FieldExpr>,
        members: ReadonlyMap<string, ReadonlyMap<string, FieldExpr>>,
        loopIterVars?: ReadonlySet<string>
    ): void {
        if (expr.kind === 'call') {
            const firstCsl = expr.args.findIndex(a => mayExpandAsCslArg(a, locals))
            if (firstCsl >= 0) {
                this.callFirstCslSlot.set(expr, firstCsl)
            }
            const target = this.calls.getBound(scope, expr.calleeName)
            if (typeof target === 'object') {
                this.recordEdge(scope, target, expr, locals)
            } else if (expr.calleeName === 'feval' && !this.calls.isBuiltinShadowedInWorkspace(scope, 'feval')) {
                const first = expr.args[0]
                const targetName = first?.kind === 'literal' ? (first.stringValue ?? first.handleName) : undefined
                if (targetName != null) {
                    const fn = this.calls.getBound(scope, targetName)
                    if (typeof fn === 'object') {
                        this.recordEdge(scope, fn, { ...expr, calleeName: targetName, args: expr.args.slice(1) }, locals)
                    }
                } else {
                    this.hasDynamicCall = true
                }
            } else if (expr.capturedCall != null && !this.calls.isBuiltinShadowedInWorkspace(scope, 'evalc')) {
                const fn = this.calls.getBound(scope, expr.capturedCall.calleeName)
                if (typeof fn === 'object') {
                    this.recordEdge(scope, fn, expr.capturedCall, locals)
                }
            }
        } else if (expr.kind === 'indexed_access') {
            const handle = this.calls.handle(scope, expr)
            if (handle != null) {
                this.recordEdge(scope, handle, {
                    kind: 'call',
                    calleeName: handle.qualifiedName,
                    calleeComponents: [],
                    args: expr.indexExprs,
                    isCommandSyntax: false,
                    range: expr.range,
                    rawText: expr.rawText
                }, locals)
            } else if (
                scope.isClassMethod && !scope.isStaticMethod && expr.indexKind === 'paren' &&
                expr.trailingSegments.length === 0 && expr.base.kind === 'dotted_access' &&
                expr.base.rootName === scope.inputParams[0] && expr.base.path.length === 1
            ) {
                const method = this.calls.privateStaticCall(scope, expr.base.path[0])
                if (method != null) {
                    this.recordEdge(scope, method, {
                        kind: 'call',
                        calleeName: method.qualifiedName,
                        calleeComponents: [],
                        args: expr.indexExprs,
                        isCommandSyntax: false,
                        range: expr.range,
                        rawText: expr.rawText
                    }, locals)
                }
            }
        } else if (expr.kind === 'literal' && expr.handleName != null) {
            const fn = this.calls.getBound(scope, expr.handleName)
            if (typeof fn === 'object' && !this.calls.isLocalHandleCall(scope, expr)) {
                this.escapedHandles.add(fn)
            }
        } else if (expr.kind === 'var' || expr.kind === 'dotted_access') {
            const key = expr.kind === 'var' ? expr.name : expr.rootName
            const binding = locals.get(key)
            if (binding != null) {
                this.definitions.set(expr, binding)
                if (expr.kind === 'var' && loopIterVars?.has(key) === true) {
                    this.forLoopIterExprs.add(expr)
                }
            }
            const record = members.get(key)
            if (record != null) this.records.set(expr, new Map(record))
        }
    }

    /** Resolve the single key in a fallback record at this call, before
     * joining returns from helpers called with different fallback fields. */
    private readonly fallbackSelectors = new Map<BoundScopeFieldIR, Fallback | null>()

    fallback (fn: BoundScopeFieldIR): Fallback | undefined {
        if (!this.fallbackSelectors.has(fn)) this.fallbackSelectors.set(fn, this.detectFallback(fn) ?? null)
        return this.fallbackSelectors.get(fn) ?? undefined
    }

    private detectFallback (fn: BoundScopeFieldIR): Fallback | undefined {
        if (fn.hasVarargin) return
        const [list, select, ...tail] = fn.statements
        if (fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation || list?.kind !== 'assign' || list.lhs.kind !== 'var') return
        if (list.rhs.kind === 'indexed_access' && list.rhs.indexKind === 'brace' && list.rhs.base.kind === 'var' &&
            list.rhs.indexExprs.length === 1 && list.rhs.indexExprs[0].kind === 'literal' &&
            list.rhs.indexExprs[0].numericValue === 1 && list.rhs.trailingSegments.length === 0) {
            const name = list.lhs.name
            const slot = fn.inputParams.indexOf(list.rhs.base.name)
            const changed = new Set<string>()
            collectWrittenVarsInStmts(fn.statements.slice(1), changed)
            if (slot >= 0 && !fn.inputParams.includes(name) && !fn.outputParams.includes(name) &&
                !changed.has(name) && isTrackableLocalVar(fn, name)) return { name, slot, cell: true }
        }
        if (list.rhs.kind !== 'fieldnames' || list.rhs.base.kind !== 'var' ||
            this.calls.isBuiltinShadowedInWorkspace(fn, 'fieldnames') ||
            select?.kind !== 'assign' || select.lhs.kind !== 'var' || select.lhs.name !== list.lhs.name ||
            select.rhs.kind !== 'indexed_access' || select.rhs.indexKind !== 'brace' || select.rhs.base.kind !== 'var' ||
            select.rhs.base.name !== list.lhs.name || select.rhs.indexExprs.length !== 1 ||
            select.rhs.indexExprs[0].kind !== 'literal' || select.rhs.indexExprs[0].numericValue !== 1 ||
            select.rhs.trailingSegments.length > 0) return
        const name = list.lhs.name
        const slot = fn.inputParams.indexOf(list.rhs.base.name)
        const changed = new Set<string>()
        collectWrittenVarsInStmts(tail, changed)
        if (slot >= 0 && !fn.inputParams.includes(name) && !fn.outputParams.includes(name) &&
            !changed.has(name) && isTrackableLocalVar(fn, name)) return { name, slot }
    }

    private isExpandedBefore (call: Call, slot: number): boolean {
        const firstCsl = this.callFirstCslSlot.get(call)
        if (firstCsl != null) return firstCsl < slot
        return call.args.slice(0, slot).some(e => mayExpandAsCslArg(e))
    }

    fallbackKey (fn: BoundScopeFieldIR, call: Call): [string, KeyLiteralItem] | undefined {
        const key = this.fallback(fn)
        if (key == null || this.isExpandedBefore(call, key.slot)) return
        const arg = call.args[key.slot]
        if (key.cell === true) {
            const first = arg?.kind === 'cell_literal' && arg.dimensions?.rows === 1 ? arg.elements[0] : undefined
            if (first?.kind !== 'literal' || first.stringValue == null || !isValidMatlabFieldName(first.stringValue)) return
            return [key.name, { key: first.stringValue, range: first.innerRange ?? first.range }]
        }
        if (arg?.kind !== 'struct_literal' || arg.operands.length !== 1 || arg.operands[0].knownKey == null) return
        return [key.name, arg.operands[0].knownKey]
    }

    onlyCall (scope: BoundScopeFieldIR, call: Call): boolean {
        if (this.hasDynamicCall || this.escapedHandles.has(scope)) return false
        const inputs = this.inputs.get(scope)
        return inputs?.length === 1 && inputs[0].call === call
    }

    names (scope: BoundScopeFieldIR, expr: FieldExpr): Names | undefined {
        if (expr.kind === 'var') {
            const slot = scope.inputParams.indexOf(expr.name)
            // Literal key calls are instantiated separately, with their own range.
            if (scope.keyParamIndices.includes(slot) && this.inputs.get(scope)?.some(
                edge => edge.call.args[slot]?.kind === 'literal') === true) return
        }
        if (!this.cache.has(expr)) this.cache.set(expr, this.resolve({ scope, expr }, '', new Set()) ?? null)
        return this.cache.get(expr) ?? undefined
    }

    private resolve (
        { scope, expr }: Value,
        member: string,
        active: Set<FieldExpr>,
        forLoopMode: 'none' | 'column' | 'cell_column' = 'none'
    ): Names | undefined {
        if (active.has(expr) || active.size >= 24 || scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation) return
        const path = new Set(active).add(expr)
        const follow = (
            e: FieldExpr,
            field = '',
            sc = scope,
            mode: 'none' | 'column' | 'cell_column' = forLoopMode
        ): Names | undefined =>
            this.resolve({ scope: sc, expr: e }, field, path, mode)
        if (member === '') {
            if (forLoopMode === 'column') {
                const rowKeys = parseStaticRowStringArrayLiterals(expr)
                if (rowKeys != null && rowKeys.length > 0 && rowKeys.every(k => isValidMatlabFieldName(k.key))) {
                    return rowKeys.map(k => k.key)
                }
                if (expr.kind === 'literal' || expr.kind === 'cell_literal' || expr.kind === 'composite') {
                    return
                }
            } else if (forLoopMode === 'cell_column') {
                if (expr.kind === 'cell_literal') {
                    if (expr.dimensions?.rows !== 1) return
                    const keys = parseStringArrayOrCellstrLiterals(expr)
                    if (keys != null && keys.length > 0 && keys.every(k => isValidMatlabFieldName(k.key))) {
                        return keys.map(k => k.key)
                    }
                    return
                }
                if (expr.kind === 'literal' || expr.kind === 'composite') {
                    return
                }
            } else {
                const keys = parseStringArrayOrCellstrLiterals(expr)
                if (keys != null && keys.length > 0 && keys.every(k => isValidMatlabFieldName(k.key))) return keys.map(k => k.key)
            }
            if (expr.kind === 'indexed_access' && expr.indexKind === 'brace' && expr.trailingSegments.length === 0 &&
                expr.indexExprs.length === 1 && ['literal', 'var'].includes(expr.indexExprs[0].kind)) {
                if (this.forLoopIterExprs.has(expr.base)) {
                    const idxExpr = expr.indexExprs[0]
                    if (idxExpr.kind === 'literal' && idxExpr.numericValue === 1) {
                        const binding = this.definitions.get(expr.base)
                        if (binding != null) return follow(binding, '', scope, 'cell_column')
                    }
                    return
                }
                return follow(expr.base, '', scope, forLoopMode === 'none' ? 'none' : 'cell_column')
            }
            if (expr.kind === 'fieldnames' && !this.calls.isBuiltinShadowedInWorkspace(scope, 'fieldnames')) {
                return follow(expr.base, '*', scope, 'none')
            }
        }
        if (expr.kind === 'struct_literal' && member !== '' && expr.operands.every(op => op.knownKey != null)) {
            if (member === '*') return expr.operands.map(op => op.knownKey?.key ?? '')
            const [head, ...rest] = member.split('.')
            const op = expr.operands.find(op => op.knownKey?.key === head)
            if (op?.valueWrapper === 'direct' && op.valueExpr != null) return follow(op.valueExpr, rest.join('.'))
            return
        }
        if (expr.kind === 'call') {
            const fn = this.calls.getBound(scope, expr.calleeName)
            if (fn === 'external' && (expr.calleeName === 'char' || expr.calleeName === 'string') &&
                expr.args.length === 1 && !this.calls.isBuiltinShadowedInWorkspace(scope, expr.calleeName)) return follow(expr.args[0], member)
            if (typeof fn !== 'object' || fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation || fn.statements.length === 0) return
            if (member === '' && fn.statements.length === 1) {
                const only = fn.statements[0]
                if (only.kind === 'assign' && only.lhs.kind === 'var' && only.lhs.name === fn.outputParams[0] &&
                    (only.rhs.kind === 'cell_literal' || only.rhs.kind === 'composite')) return follow(only.rhs, '', fn)
            }
            if (member !== '' && fn.statements.every(s => s.kind === 'assign' && s.lhs.kind === 'dotted' &&
                s.lhs.rootName === fn.outputParams[0] && s.lhs.path.length === 1 && s.rhs.kind === 'var' &&
                s.rhs.name !== fn.outputParams[0])) {
                const stmt = fn.statements.slice().reverse().find(s => s.kind === 'assign' && s.lhs.kind === 'dotted' && s.lhs.path[0] === member)
                if (stmt?.kind !== 'assign' || stmt.rhs.kind !== 'var') return
                if (stmt.rhs.name === 'varargin') return
                const slot = fn.inputParams.indexOf(stmt.rhs.name)
                if (fn.hasRepeatingArgs && fn.firstRepeatingParamIndex != null && slot >= fn.firstRepeatingParamIndex) return
                if (slot >= 0 && expr.args[slot] != null && !this.isExpandedBefore(expr, slot)) return follow(expr.args[slot])
            }
            return
        }
        if (expr.kind === 'dotted_access') member = [...expr.path, ...member === '' ? [] : [member]].join('.')
        else if (expr.kind !== 'var') return
        const key = expr.kind === 'var' ? expr.name : expr.rootName
        if (!isTrackableLocalVar(scope, key)) return
        const [head, ...rest] = member.split('.')
        const assigned = this.records.get(expr)?.get(head)
        if (assigned != null) return follow(assigned, rest.join('.'))
        const binding = this.definitions.get(expr)
        if (binding != null) {
            const nextMode = this.forLoopIterExprs.has(expr) ? 'column' : forLoopMode
            return follow(binding, member, scope, nextMode)
        }
        const slot = scope.inputParams.indexOf(key)
        const edges = this.inputs.get(scope)
        if (slot < 0 || edges == null || this.hasDynamicCall || this.escapedHandles.has(scope) || scope.isScriptGlobal ||
            (scope.isPrimaryFunction && (member === '' || member === '*')) || (scope.isClassMethod && member === '') || key === 'varargin') return
        if (!this.writes.has(scope)) {
            const changed = new Set<string>()
            collectWrittenVarsInStmts(scope.statements, changed)
            this.writes.set(scope, changed)
        }
        if (this.writes.get(scope)?.has(key) === true) return
        const values = new Set<string>()
        for (const edge of edges) {
            const arg = edge.call.args[slot]
            if (arg == null || this.isExpandedBefore(edge.call, slot)) return
            const names = follow(arg, member, edge.scope)
            if (names == null || names.length === 0) return
            for (const k of names) values.add(k)
        }
        return [...values]
    }
}

function isSinglePositiveIntLiteral (exprs: readonly FieldExpr[]): boolean {
    return exprs.length === 1 &&
        exprs[0].kind === 'literal' &&
        exprs[0].numericValue != null &&
        Number.isInteger(exprs[0].numericValue) &&
        exprs[0].numericValue >= 1
}

export function mayExpandAsCslArg (arg: FieldExpr, locals?: ReadonlyMap<string, FieldExpr>): boolean {
    if (arg.kind === 'dotted_access') {
        if (arg.path.length === 1) {
            const def = locals?.get(arg.rootName)
            if (def?.kind === 'struct_literal' && def.shape === 'scalar') {
                return false
            }
        }
        return true
    }
    if (arg.kind === 'dynamic_field') {
        if (arg.base.kind === 'var') {
            const def = locals?.get(arg.base.name)
            if (def?.kind === 'struct_literal' && def.shape === 'scalar') {
                return false
            }
        }
        return true
    }
    if (arg.kind === 'indexed_access') {
        if (arg.indexKind === 'brace') {
            return arg.trailingSegments.length > 0 || !isSinglePositiveIntLiteral(arg.indexExprs)
        }
        if (arg.trailingSegments.length > 0) {
            return !isSinglePositiveIntLiteral(arg.indexExprs) ||
                arg.trailingSegments.length > 1 ||
                arg.trailingSegments[0].kind !== 'static'
        }
    }
    return false
}
