// Copyright 2026 The MathWorks, Inc.

import { FieldSelectorDomains, mayExpandAsCslArg } from './FieldSelectorDomains'
import { FieldCallAnalysis } from './FieldCallAnalysis'
import { CacheTupleFacts } from './CacheTuple'
import { someFieldExprChild, someFieldStmtChild } from './FieldControlFlow'
import type { BoundScopeFieldIR, FieldExpr, FieldStmt, FileFieldPathIR } from './FieldIR'
import {
    collectVarMentionsInStmts,
    collectWrittenVarsInStmts,
    isTrackableLocalVar,
    isValidMatlabFieldName
} from './FieldPathExtractor'

type Names = readonly string[]

function literalNames (expr: FieldExpr | undefined): Names | undefined {
    if (expr?.kind !== 'cell_literal' || expr.elements.length === 0) return
    const keys: string[] = []
    for (const item of expr.elements) {
        if (item.kind !== 'literal' || item.stringValue == null || !isValidMatlabFieldName(item.stringValue)) return
        keys.push(item.stringValue)
    }
    return keys
}

/** Literal field names visible at an expression. A variable-length argument
 * has a finite domain only when every caller supplying that slot is known. */
export class FieldKeyFacts {
    readonly domains: FieldSelectorDomains
    readonly tuples = new CacheTupleFacts()
    readonly membershipKeys = new WeakMap<FieldExpr, Names>()
    private readonly validators = new Map<BoundScopeFieldIR, { list: FieldExpr, calls: Map<FieldExpr, Names> }>()
    readonly checkedFields = new WeakMap<FieldExpr, Names>()
    readonly excluded = new WeakMap<FieldExpr, Names>()
    readonly selections = new WeakMap<FieldExpr, Names>()
    private readonly names = new WeakMap<FieldExpr, Names>()
    private readonly argumentsByKey = new Map<string, Map<string, Set<string> | null>>()
    private readonly rest = new Map<string, Map<number, Set<string> | null>>()
    private readonly members = new Map<string, Map<number, Map<string, Set<string>>>>()
    private readonly rootKeys = new Map<string, Map<string, Names>>()
    private readonly escapedHandles = new Set<string>()
    private hasDynamicFeval = false

    constructor (private readonly calls: FieldCallAnalysis, files: ReadonlyMap<string, FileFieldPathIR>) {
        this.domains = new FieldSelectorDomains(calls)
        for (const sc of calls.boundScopes.values()) {
            const list = this.membershipCheck(sc)
            if (list != null) this.validators.set(sc, { list, calls: new Map() })
        }
        for (const sc of calls.boundScopes.values()) this.visitScope(sc, true)
        for (const [target, check] of this.validators) {
            if (check.calls.size === 0) continue
            // Require the declaration and exactly the resolved calls. This
            // also rejects an escaped handle or a name passed to feval.
            const source = files.get(target.fileKey)?.sourceIndex.text
            const mentions = source?.match(new RegExp('\\b' + target.shortName + '\\b', 'g'))
            if (mentions?.length !== check.calls.size + 1) continue
            // The call-site records below replace the open enumeration.
            this.checkedFields.set(check.list, [])
            for (const [call, keys] of check.calls) this.membershipKeys.set(call, keys)
        }
        for (const sc of calls.boundScopes.values()) {
            this.visitScope(sc, false)
            for (const name of sc.persistentVars) {
                const keys = this.persistentFields(sc, name)
                if (keys != null) {
                    const table = this.rootKeys.get(sc.scopeKey) ?? new Map<string, Names>()
                    table.set(name, keys)
                    this.rootKeys.set(sc.scopeKey, table)
                }
            }
        }
    }

    get (expr: FieldExpr | undefined): Names | undefined {
        return expr == null ? undefined : this.names.get(expr)
    }

    canBindSlots (sc: BoundScopeFieldIR): boolean {
        return sc.hasVarargin && !sc.hasSelfWorkspaceMutation && !sc.hasCallerWorkspaceMutation && !this.hasDynamicFeval && !this.escapedHandles.has(sc.scopeKey) && this.rest.get(sc.scopeKey)?.has(0) !== true
    }

    isScopeOpenToIndirectCalls (scopeKey: string): boolean {
        return this.hasDynamicFeval || this.escapedHandles.has(scopeKey)
    }

    fields (sc: BoundScopeFieldIR, name: string): Names | undefined {
        return this.rootKeys.get(sc.scopeKey)?.get(name)
    }

    /** A persistent dictionary can hold arbitrary values even when all of its
     * top-level names are fixed by the indexed writes. */
    private persistentFields (sc: BoundScopeFieldIR, name: string): Names | undefined {
        if (sc.nestedMutatedVars.has(name) || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation) return undefined
        const keys = new Set<string>()
        let initialized = false
        const unknownWrite = (stmts: readonly FieldStmt[]): boolean => stmts.some(stmt => {
            if (stmt.kind === 'bare_load') return true
            if (someFieldStmtChild(stmt, {
                onExpr: e => e.kind === 'call' && ['eval', 'evalc', 'assignin', 'run'].includes(e.calleeName),
                onBlock: unknownWrite,
                includeStructMergeFallback: false
            })) return true
            if (stmt.kind === 'branch' || stmt.kind === 'try_catch' || stmt.kind === 'loop') {
                return (stmt.kind === 'loop' && stmt.loopVar === name) || (stmt.kind === 'try_catch' && stmt.catchVar === name)
            }
            const written = new Set<string>()
            collectWrittenVarsInStmts([stmt], written)
            if (!written.has(name)) return false
            if (stmt.kind !== 'assign') return true
            const { lhs, rhs } = stmt
            if (lhs.kind === 'var') {
                if (rhs.kind === 'rmfield' && rhs.base.kind === 'var' && rhs.base.name === name) return false
                if (rhs.kind !== 'struct_literal' || rhs.operands.length !== 0) return true
                initialized = true
            } else if (lhs.kind === 'dotted') keys.add(lhs.path[0])
            else if (lhs.kind === 'dynamic_field') {
                const names = lhs.staticPrefix.length > 0 ? [lhs.staticPrefix[0]] : this.get(lhs.keyExpr)
                if (names == null) return true
                for (const key of names) keys.add(key)
            } else return true
            return false
        })
        return !unknownWrite(sc.statements) && initialized ? [...keys] : undefined
    }

    /** Bound an unlinked selector by its workspace call sites. Do not
     * substitute this union into the body of a particular invocation. */
    argumentNames (sc: BoundScopeFieldIR, expr: FieldExpr): Names | undefined {
        if (expr.kind !== 'var' || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation || this.hasDynamicFeval || this.escapedHandles.has(sc.scopeKey)) return
        const names = this.argumentsByKey.get(sc.scopeKey)?.get(expr.name)
        if (names == null) return
        const changed = new Set<string>()
        collectWrittenVarsInStmts(sc.statements, changed)
        if (!changed.has(expr.name)) return [...names]
    }

    /** A request selector is finite only when every indexed caller
     * supplies a literal member and the callee leaves the input intact. */
    selector (sc: BoundScopeFieldIR, expr: FieldExpr): Names | undefined {
        const known = this.selections.get(expr)
        if (known != null || expr.kind !== 'dotted_access' || expr.path.length !== 1 || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation ||
            this.hasDynamicFeval || this.escapedHandles.has(sc.scopeKey)) return known
        const index = sc.inputParams.indexOf(expr.rootName)
        if (index < 0 || !isTrackableLocalVar(sc, expr.rootName)) return
        const names = this.members.get(sc.scopeKey)?.get(index)?.get(expr.path[0])
        if (names == null) return
        const writes = new Set<string>()
        collectWrittenVarsInStmts(sc.statements, writes)
        if (!writes.has(expr.rootName)) return [...names]
    }

    private recordMembers (callee: BoundScopeFieldIR, args: readonly FieldExpr[], locals: Map<string, FieldExpr>): void {
        const records = this.members.get(callee.scopeKey) ?? new Map<number, Map<string, Set<string>>>()
        const seen = this.members.has(callee.scopeKey)
        this.members.set(callee.scopeKey, records)
        for (const [index, param] of callee.inputParams.entries()) {
            if (param == null) continue
            const arg = args[index]
            const record = arg?.kind === 'var' ? locals.get(arg.name) : arg
            const previous = records.get(index)
            if (seen && previous == null) continue
            const choices = new Map<string, Set<string>>()
            if (record?.kind === 'struct_literal' && record.operands.every(op => op.knownKey != null) &&
                !args.slice(0, index).some(a => mayExpandAsCslArg(a, locals))) {
                for (const op of record.operands) {
                    const field = op.knownKey?.key
                    if (field == null) continue
                    const names = op.valueExpr == null ? undefined : this.get(op.valueExpr) ?? this.selections.get(op.valueExpr)
                    if (names == null || op.valueWrapper !== 'direct' || (seen && previous?.has(field) !== true)) {
                        choices.delete(field)
                        continue
                    }
                    choices.set(field, new Set([...(previous?.get(field) ?? []), ...names]))
                }
            }
            if (choices.size === 0) records.delete(index)
            else records.set(index, choices)
        }
    }

    /** A file-local validator can check membership in two literal lists.
     * Link the check to each supplying call. A union would attribute one
     * record's optional fields to every other record using the helper. */
    private membershipCheck (sc: BoundScopeFieldIR): FieldExpr | undefined {
        if (sc.isPrimaryFunction || sc.isClassMethod || sc.isScriptGlobal || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation ||
            sc.outputParams.length !== 0) return
        const [value, required, optional] = sc.inputParams
        if (sc.statements.length === 3) {
            const first = sc.statements[0]
            if (first.kind !== 'branch' || first.branchKind !== 'if' || first.branches.length !== 1 ||
                first.hasElseOrOtherwise || sc.inputParams.length !== 3 || this.calls.isBuiltinShadowedInWorkspace(sc, 'nargin')) return
            const { condExpr, body } = first.branches[0]
            if (condExpr?.kind !== 'composite' || !/^nargin\s*<\s*3$/.test(condExpr.rawText) ||
                body.length !== 1 || body[0].kind !== 'assign' || body[0].lhs.kind !== 'var' ||
                body[0].lhs.name !== optional || body[0].rhs.kind !== 'cell_literal' || !body[0].rhs.isEmpty) return
        } else if (sc.statements.length !== 2) return
        const [list, check] = sc.statements.slice(-2)
        if (value == null || required == null || optional == null ||
            list.kind !== 'assign' || list.lhs.kind !== 'var' || list.rhs.kind !== 'fieldnames' ||
            list.rhs.base.kind !== 'var' || list.rhs.base.name !== value ||
            check.kind !== 'expr' || check.expr.kind !== 'call') return
        const names = list.lhs.name
        if (sc.inputParams.includes(names) || ![value, names, required, optional].every(n => isTrackableLocalVar(sc, n)) ||
            ['fieldnames', 'all', 'ismember'].some(n => this.calls.isBuiltinShadowedInWorkspace(sc, n))) return
        const test = check.expr.args[0]
        if (test?.kind !== 'short_circuit' || test.operator !== '&&' || test.operands.length !== 2) return
        const [a, b] = test.operands.map(e => {
            if (e.kind !== 'call' || e.calleeName !== 'all' || e.args.length !== 1) return undefined
            const inner = e.args[0]
            return inner.kind === 'call' && inner.calleeName === 'ismember' && inner.args.length === 2 ? inner.args : undefined
        })
        if (a == null || b == null || a[0].kind !== 'var' || a[0].name !== required ||
            a[1].kind !== 'var' || a[1].name !== names || b[0].kind !== 'var' || b[0].name !== names ||
            b[1].kind !== 'composite' || !new RegExp('^\\[\\s*' + required + '\\s*,\\s*' + optional + '\\s*\\]$').test(b[1].rawText)) return
        if (check.expr.args.slice(1).some(e => e.kind !== 'literal' && (e.kind !== 'var' || !sc.inputParams.includes(e.name)))) return

        const demand = this.calls.getBound(sc, check.expr.calleeName)
        if (typeof demand !== 'object' || demand.statements.length !== 1) return
        const guard = demand.statements[0]
        if (guard.kind !== 'branch' || guard.branchKind !== 'if' || guard.branches.length !== 1 || guard.hasElseOrOtherwise) return
        const { condExpr, body } = guard.branches[0]
        if (condExpr?.kind !== 'unary_not' || condExpr.operand.kind !== 'var' ||
            condExpr.operand.name !== demand.inputParams[0] || !this.calls.rejects(demand, body)) return
        return list.rhs
    }

    private recordCheck (
        scope: BoundScopeFieldIR, target: BoundScopeFieldIR, call: Extract<FieldExpr, { kind: 'call' }>,
        locals: ReadonlyMap<string, FieldExpr>
    ): void {
        const check = this.validators.get(target)
        if (check == null) return
        // Resolve a named list at this call. Branch and indexed mutations
        // invalidate the reaching definition in visitBlock.
        const resolveList = (expr: FieldExpr | undefined): FieldExpr | undefined =>
            expr?.kind === 'var' && isTrackableLocalVar(scope, expr.name) && !scope.hasSelfWorkspaceMutation && !scope.hasCallerWorkspaceMutation
                ? locals.get(expr.name)
                : expr
        const value = call.args[0]
        const must = literalNames(resolveList(call.args[1]))
        const optional = resolveList(call.args[2])
        const omitted = target.statements.length === 3 && call.args.length === 2
        const may = omitted || (optional?.kind === 'cell_literal' && optional.isEmpty) ? [] : literalNames(optional)
        if (must == null || may == null || (value?.kind !== 'var' && value?.kind !== 'dotted_access') ||
            (!omitted && call.args.length !== target.inputParams.length)) {
            this.validators.delete(target)
            return
        }
        check.calls.set(call, [...new Set([...must, ...may])])
    }

    private recordArguments (callee: BoundScopeFieldIR, args: readonly FieldExpr[], locals: ReadonlyMap<string, FieldExpr>): void {
        for (const index of callee.keyParamIndices) {
            const param = callee.inputParams[index]
            const arg = args[index]
            if (param == null) continue
            const slots = this.argumentsByKey.get(callee.scopeKey) ?? new Map<string, Set<string> | null>()
            this.argumentsByKey.set(callee.scopeKey, slots)
            const names = this.get(arg) ?? this.selections.get(arg)
            if (names == null || args.slice(0, index).some(a => mayExpandAsCslArg(a, locals))) slots.set(param, null)
            else if (slots.get(param) !== null) slots.set(param, new Set([...(slots.get(param) ?? []), ...names]))
        }
        if (!callee.hasVarargin) return
        const start = callee.inputParams.indexOf('varargin')
        if (start < 0) return
        let slots = this.rest.get(callee.scopeKey)
        if (slots == null) {
            slots = new Map()
            this.rest.set(callee.scopeKey, slots)
        }
        for (let i = 0; i < args.length; i++) {
            const arg = args[i]
            if (mayExpandAsCslArg(arg, locals)) {
                // A comma-separated list can shift every subsequent argument.
                slots.set(0, null)
                break
            }
            if (i < start) continue
            const slot = i - start + 1
            const keys = this.get(arg)
            if (keys == null) slots.set(slot, null)
            else if (slots.get(slot) !== null) slots.set(slot, new Set([...(slots.get(slot) ?? []), ...keys]))
        }
    }

    private visitScope (sc: BoundScopeFieldIR, collect: boolean): void {
        const written = new Set<string>()
        collectWrittenVarsInStmts(sc.statements, written)
        const slots = !collect && !written.has('varargin') ? this.rest.get(sc.scopeKey) : undefined
        const builtin = (name: string): boolean => this.calls.getBound(sc, name) === 'external' &&
            !this.calls.isBuiltinShadowedInWorkspace(sc, name)
        // On a normal exit, setdiff(fieldnames(s), allowed) must be empty.
        // Do not treat arbitrary fieldnames calls as validation.
        const checkAllowed = (
            stmt: FieldStmt,
            next: FieldStmt | undefined,
            remainingStmts: readonly FieldStmt[],
            locals: Map<string, FieldExpr>
        ): void => {
            if (stmt.kind !== 'assign' || stmt.lhs.kind !== 'var' || stmt.rhs.kind !== 'call' ||
                stmt.rhs.calleeName !== 'setdiff' || stmt.rhs.args.length !== 2 ||
                !['setdiff', 'fieldnames'].every(builtin)) return
            const [operand, list] = stmt.rhs.args
            const input = operand.kind === 'var' ? locals.get(operand.name) : operand
            if (input == null) return
            const fields = input.kind === 'call' && input.calleeName === 'string' && input.args.length === 1 &&
                builtin('string')
                ? input.args[0]
                : input
            if (fields.kind !== 'fieldnames') return
            const supplied = list.kind === 'var' ? locals.get(list.name) : list
            const keys = literalNames(supplied) ?? (supplied?.kind === 'call' ? this.domains.names(sc, supplied) : undefined)
            if (keys == null) return
            if (next?.kind === 'loop' && next.loopKind === 'for' && next.body.length === 1 &&
                next.body[0].kind === 'expr' && next.body[0].expr.kind === 'call' && fields.base.kind === 'var') {
                // A local validator called only on entries in the difference
                // cannot select a key that setdiff has removed.
                const call = next.body[0].expr
                const [record, key] = call.args
                if (call.args.length !== 2 || record.kind !== 'var' || record.name !== fields.base.name ||
                    key.kind !== 'indexed_access' || key.indexKind !== 'brace' || key.base.kind !== 'var' ||
                    key.base.name !== stmt.lhs.name || key.trailingSegments.length > 0 ||
                    key.indexExprs.length !== 1 || key.indexExprs[0].kind !== 'var' ||
                    key.indexExprs[0].name !== next.loopVar || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation) return
                const fn = this.calls.getBound(sc, call.calleeName)
                if (typeof fn !== 'object' || fn.isPrimaryFunction || fn.isClassMethod || fn.inputParams.length !== 2 ||
                    fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation || fn.statements.length !== 1 || !this.domains.onlyCall(fn, call)) return
                const guard = fn.statements[0]
                const test = guard.kind === 'branch' && guard.branchKind === 'if' ? guard.branches[0]?.condExpr : undefined
                const read = test?.kind === 'unary_not' && test.operand.kind === 'call' &&
                    test.operand.calleeName === 'isempty'
                    ? test.operand.args[0]
                    : undefined
                if (read?.kind !== 'dynamic_field' || read.base.kind !== 'var' || read.base.name !== fn.inputParams[0] ||
                    read.keyExpr.kind !== 'var' || read.keyExpr.name !== fn.inputParams[1]) return
                this.excluded.set(fields, keys)
                this.excluded.set(read, keys)
                return
            }
            if (!builtin('isempty') || next?.kind !== 'branch' || next.branchKind !== 'if' || next.branches.length !== 1 || next.hasElseOrOtherwise) return
            const { condExpr, body } = next.branches[0]
            if (condExpr?.kind !== 'unary_not' || condExpr.operand.kind !== 'call' ||
                condExpr.operand.calleeName !== 'isempty' || condExpr.operand.args.length !== 1 ||
                condExpr.operand.args[0].kind !== 'var' || condExpr.operand.args[0].name !== stmt.lhs.name) return
            const first = body[0]
            if (first?.kind === 'expr' && this.calls.isDirectAlwaysThrowExpr(sc, first.expr)) {
                if (operand.kind === 'var') {
                    const laterMentions = new Set<string>()
                    collectVarMentionsInStmts(remainingStmts, laterMentions)
                    if (laterMentions.has(operand.name)) return
                }
                this.checkedFields.set(fields, keys)
                return
            }
            // Iterating the difference can only select names outside the list.
            // Keep the open domain for queries about any other field.
            if (first?.kind !== 'loop' || first.loopKind !== 'for' || fields.base.kind !== 'var') return
            const guard = first.body[0]
            if (guard?.kind !== 'branch' || guard.branchKind !== 'if') return
            const test = guard.branches[0].condExpr
            if (test?.kind !== 'unary_not' || test.operand.kind !== 'call' || test.operand.calleeName !== 'isempty') return
            const read = test.operand.args[0]
            if (read?.kind !== 'dynamic_field' || read.base.kind !== 'var' || read.base.name !== fields.base.name) return
            const key = read.keyExpr
            if (key.kind !== 'indexed_access' || key.indexKind !== 'brace' || key.base.kind !== 'var' ||
                key.base.name !== stmt.lhs.name || key.trailingSegments.length !== 0) return
            const written = new Set<string>()
            collectWrittenVarsInStmts(first.body, written)
            if (written.has(key.base.name) || written.has(read.base.name) || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation) return
            this.excluded.set(fields, keys)
            this.excluded.set(read, keys)
        }
        type Members = Map<string, Map<string, FieldExpr>>
        const visitBlock = (
            stmts: readonly FieldStmt[],
            locals: Map<string, FieldExpr>,
            members: Members,
            loopIterVars: Set<string>,
            mutationOut: { cleared: boolean },
            counter?: string,
            columns?: Names
        ): boolean => {
            const snapshot = (): Members => new Map([...members].map(([name, fields]) => [name, new Map(fields)]))
            const clear = (): void => {
                locals.clear()
                members.clear()
                loopIterVars.clear()
                mutationOut.cleared = true
            }
            if (sc.hasSelfWorkspaceMutation) {
                clear()
            }
            const visit = (expr: FieldExpr): boolean => {
                someFieldExprChild(expr, visit)
                if (collect) {
                    this.domains.observe(sc, expr, locals, members, loopIterVars)
                    this.tuples.record(expr, locals, builtin)
                }
                let names: Names | undefined
                if (expr.kind === 'literal' && expr.scalarType === 'string' && expr.stringValue != null &&
                    isValidMatlabFieldName(expr.stringValue)) {
                    names = [expr.stringValue]
                } else if (expr.kind === 'literal' && expr.handleName != null) {
                    if (collect) {
                        const target = this.calls.getBound(sc, expr.handleName)
                        if (typeof target === 'object' && !this.calls.isLocalHandleCall(sc, expr)) {
                            this.escapedHandles.add(target.scopeKey)
                        }
                    }
                } else if (expr.kind === 'var') {
                    if (!loopIterVars.has(expr.name)) {
                        names = this.get(locals.get(expr.name))
                        const choices = this.selections.get(locals.get(expr.name) ?? expr)
                        if (choices != null) this.selections.set(expr, choices)
                    }
                } else if (expr.kind === 'call') {
                    const target = this.calls.getBound(sc, expr.calleeName)
                    if (collect && typeof target === 'object') {
                        this.recordCheck(sc, target, expr, locals)
                        this.recordArguments(target, expr.args, locals)
                        this.recordMembers(target, expr.args, locals)
                    } else if (collect && expr.calleeName === 'feval' && !this.calls.isBuiltinShadowedInWorkspace(sc, 'feval')) {
                        const first = expr.args[0]
                        const targetName = first?.kind === 'literal' ? (first.stringValue ?? first.handleName) : undefined
                        if (targetName != null) {
                            const fn = this.calls.getBound(sc, targetName)
                            if (typeof fn === 'object') {
                                const syntheticCall = { ...expr, calleeName: targetName, args: expr.args.slice(1) }
                                this.recordCheck(sc, fn, syntheticCall, locals)
                                this.recordArguments(fn, syntheticCall.args, locals)
                                this.recordMembers(fn, syntheticCall.args, locals)
                            }
                        } else {
                            this.hasDynamicFeval = true
                        }
                    } else if (collect && expr.capturedCall != null && !this.calls.isBuiltinShadowedInWorkspace(sc, 'evalc')) {
                        const fn = this.calls.getBound(sc, expr.capturedCall.calleeName)
                        if (typeof fn === 'object') {
                            this.recordCheck(sc, fn, expr.capturedCall, locals)
                            this.recordArguments(fn, expr.capturedCall.args, locals)
                            this.recordMembers(fn, expr.capturedCall.args, locals)
                        }
                    }
                    if (target === 'external' && (expr.calleeName === 'char' || expr.calleeName === 'string') &&
                        expr.args.length === 1 && !this.calls.isBuiltinShadowedInWorkspace(sc, expr.calleeName)) {
                        names = this.get(expr.args[0])
                    }
                    if ((typeof target === 'object' && target.hasCallerWorkspaceMutation) ||
                        ['eval', 'evalc', 'evalin', 'assignin', 'run', 'load', 'clear', 'clearvars', 'feval', 'builtin'].includes(expr.calleeName)) {
                        clear()
                    }
                } else if (expr.kind === 'indexed_access') {
                    if (collect) {
                        const handle = this.calls.handle(sc, expr)
                        const privateStatic = handle == null && sc.isClassMethod && !sc.isStaticMethod &&
                            expr.indexKind === 'paren' && expr.trailingSegments.length === 0 &&
                            expr.base.kind === 'dotted_access' && expr.base.rootName === sc.inputParams[0] &&
                            expr.base.path.length === 1
                            ? this.calls.privateStaticCall(sc, expr.base.path[0])
                            : undefined
                        const indirect = handle ?? privateStatic
                        if (indirect != null) {
                            const syntheticCall: Extract<FieldExpr, { kind: 'call' }> = {
                                kind: 'call',
                                calleeName: indirect.qualifiedName,
                                calleeComponents: [],
                                args: expr.indexExprs,
                                isCommandSyntax: false,
                                range: expr.range,
                                rawText: expr.rawText
                            }
                            this.recordCheck(sc, indirect, syntheticCall, locals)
                            this.recordArguments(indirect, expr.indexExprs, locals)
                            this.recordMembers(indirect, expr.indexExprs, locals)
                            if (indirect.hasCallerWorkspaceMutation) {
                                clear()
                            }
                        }
                    }
                    if (columns != null && expr.indexKind === 'brace' &&
                        expr.base.kind === 'var' && expr.base.name === counter && expr.trailingSegments.length === 0 &&
                        expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'literal' && expr.indexExprs[0].numericValue === 1) {
                        this.selections.set(expr, columns)
                    } else if (slots != null && this.canBindSlots(sc) && expr.indexKind === 'brace' &&
                        expr.base.kind === 'var' && expr.base.name === 'varargin' && expr.trailingSegments.length === 0 &&
                        expr.indexExprs.length === 1 && expr.indexExprs[0].kind === 'literal') {
                        const keys = slots.get(expr.indexExprs[0].numericValue ?? 0)
                        if (keys != null) names = [...keys]
                    } else if (counter != null && isTrackableLocalVar(sc, counter) && expr.indexKind === 'brace' &&
                        expr.base.kind === 'var' && expr.trailingSegments.length === 0 && expr.indexExprs.length === 1 &&
                        expr.indexExprs[0].kind === 'var' && expr.indexExprs[0].name === counter) {
                        const choices = literalNames(locals.get(expr.base.name))
                        if (choices != null) this.selections.set(expr, choices)
                    }
                }
                if (names != null) this.names.set(expr, names)
                return false
            }
            for (const [index, stmt] of stmts.entries()) {
                if (!collect && !sc.hasSelfWorkspaceMutation) checkAllowed(stmt, stmts[index + 1], stmts.slice(index + 1), locals)
                const modified = new Set<string>()
                collectWrittenVarsInStmts([stmt], modified)
                const invalidate = (): void => {
                    for (const name of modified) {
                        locals.delete(name)
                        loopIterVars.delete(name)
                        if (stmt.kind === 'assign' && stmt.lhs.kind === 'dotted' && stmt.lhs.rootName === name) {
                            members.get(name)?.delete(stmt.lhs.path[0])
                        } else members.delete(name)
                    }
                }
                if (stmt.kind === 'loop' || stmt.kind === 'try_catch') invalidate()
                if (stmt.kind === 'bare_load' || stmt.kind === 'clear') clear()
                const nestedMutation = { cleared: false }
                someFieldStmtChild(stmt, {
                    onExpr: visit,
                    onBlock: nested => {
                        if (stmt.kind !== 'loop') {
                            visitBlock(nested, new Map(locals), snapshot(), new Set(loopIterVars), nestedMutation, counter, columns)
                            return false
                        }
                        const input = stmt.iterOrCondExpr
                        const bodyWrites = new Set<string>()
                        collectWrittenVarsInStmts(nested, bodyWrites)
                        const loopVar = stmt.loopKind === 'for' ? stmt.loopVar : undefined
                        const trackableLoopVar = loopVar != null && isTrackableLocalVar(sc, loopVar)
                        const names = trackableLoopVar && !bodyWrites.has(loopVar) && input?.kind === 'cell_literal' && input.dimensions?.rows === 1
                            ? literalNames(input)
                            : undefined
                        const inner = new Map(locals)
                        const innerLoopIters = new Set(loopIterVars)
                        if (loopVar != null) {
                            innerLoopIters.delete(loopVar)
                        }
                        if (trackableLoopVar && input?.kind === 'dotted_access' && !bodyWrites.has(loopVar)) {
                            inner.set(loopVar, input)
                            innerLoopIters.add(loopVar)
                        }
                        visitBlock(nested, inner, snapshot(), innerLoopIters, nestedMutation, trackableLoopVar ? loopVar : undefined, names)
                        return false
                    },
                    includeStructMergeFallback: false
                })
                if (nestedMutation.cleared) {
                    clear()
                }
                if (stmt.kind === 'assign' && stmt.lhs.kind === 'dotted' && stmt.lhs.path.length === 1) {
                    const { rootName, path } = stmt.lhs
                    const previous = locals.get(rootName)
                    if (previous?.kind === 'struct_literal' && previous.operands.some(op => op.knownKey?.key === path[0])) {
                        const operands = previous.operands.map(op => op.knownKey?.key === path[0] ? { ...op, valueExpr: stmt.rhs } : op)
                        locals.set(rootName, { ...previous, operands })
                        modified.delete(rootName)
                    }
                }
                invalidate()
                if (!sc.hasSelfWorkspaceMutation && collect && stmt.kind === 'assign' && stmt.lhs.kind === 'dotted' && stmt.lhs.path.length === 1 &&
                    isTrackableLocalVar(sc, stmt.lhs.rootName)) {
                    const { rootName, path } = stmt.lhs
                    const fields = members.get(rootName) ?? new Map<string, FieldExpr>()
                    fields.set(path[0], stmt.rhs)
                    members.set(rootName, fields)
                }
                if (!sc.hasSelfWorkspaceMutation && stmt.kind === 'assign' && stmt.lhs.kind === 'var' && isTrackableLocalVar(sc, stmt.lhs.name)) {
                    locals.set(stmt.lhs.name, stmt.rhs)
                    loopIterVars.delete(stmt.lhs.name)
                }
            }
            return false
        }
        visitBlock(sc.statements, new Map(), new Map(), new Set(), { cleared: false })
    }
}
