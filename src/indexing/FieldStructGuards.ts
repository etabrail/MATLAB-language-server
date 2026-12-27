// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import type { BoundScopeFieldIR, FieldExpr, FieldStmt } from './FieldIR'
import { collectWrittenVarsInStmts, isTrackableLocalVar } from './FieldPathExtractor'

type Scope = BoundScopeFieldIR
type Call = Extract<FieldExpr, { kind: 'call' }>
interface Fact { name: string, path: string[] }

function reference (expr: FieldExpr | undefined): Fact | undefined {
    if (expr?.kind === 'var') return { name: expr.name, path: [] }
    if (expr?.kind === 'dotted_access') return { name: expr.rootName, path: [...expr.path] }
}

/** Normal returns from validators constrain the container type only.
 * Keep the original versions for field definitions, reads and escapes. */
export class FieldStructGuards {
    private readonly cache = new WeakMap<Call, Fact[]>()

    constructor (private readonly calls: FieldCallAnalysis) {}

    after (caller: Scope, call: Call): readonly Fact[] {
        let result = this.cache.get(call)
        if (result == null) {
            result = this.inspect(caller, call, new Set())
            this.cache.set(call, result)
        }
        return result
    }

    afterGuard (scope: Scope, stmt: FieldStmt): Fact[] {
        if (scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation || this.calls.isBuiltinShadowedInWorkspace(scope, 'isstruct')) return []
        const condition = this.throwsUnless(scope, stmt)
        if (condition == null) return []
        const tests = condition.kind === 'short_circuit' && condition.operator === '||' ? condition.operands : [condition]
        const facts: Fact[] = []
        for (const test of tests) {
            if (test.kind !== 'unary_not' || test.operand.kind !== 'call' || test.operand.calleeName !== 'isstruct' ||
                test.operand.args.length !== 1) continue
            const ref = reference(test.operand.args[0])
            if (ref != null) facts.push(ref)
        }
        return facts
    }

    /** A successful member write on every cell proves that the contents
     * are non-cell. It does not establish the type of the member written. */
    afterLoop (scope: Scope, stmt: Extract<FieldStmt, { kind: 'loop' }>): Fact[] {
        if (stmt.loopKind !== 'for' || stmt.isParfor === true || stmt.body.length !== 1 ||
            stmt.iterOrCondExpr?.kind !== 'composite' || scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation ||
            this.calls.isBuiltinShadowedInWorkspace(scope, 'numel')) return []
        const only = stmt.body[0]
        if (only.kind !== 'assign' || only.lhs.kind !== 'indexed') return []
        const target = only.lhs
        if (target.indexKind !== 'brace' || target.indexExprs.length !== 1 || target.staticPrefix.length > 0 ||
            target.trailingStatic.length === 0 || target.hasTrailingDynamic || target.indexExprs[0].kind !== 'var' ||
            target.indexExprs[0].name !== stmt.loopVar || target.rootName === stmt.loopVar ||
            stmt.iterOrCondExpr.rawText.replace(/\s/g, '') !== '1:numel(' + target.rootName + ')') return []
        return [{ name: target.rootName, path: ['{}'] }]
    }

    private throwsUnless (scope: Scope, stmt: FieldStmt): FieldExpr | undefined {
        if (stmt.kind !== 'branch' || stmt.branchKind !== 'if' || stmt.branches.length !== 1 || stmt.hasElseOrOtherwise) return
        const { body, condExpr } = stmt.branches[0]
        if (!this.calls.rejects(scope, body)) return
        return condExpr
    }

    private inspect (caller: Scope, call: Call, active: Set<Scope>): Fact[] {
        const fn = this.calls.getBound(caller, call.calleeName)
        const isFixedSingleArgValidator =
            typeof fn === 'object' &&
            call.args.length === 1 &&
            fn.inputParams.length === 1 &&
            !fn.hasVarargin &&
            !fn.hasRepeatingArgs &&
            fn.nameValueParams.length === 0 &&
            fn.positionalParamDefaults.length === 0
        const mayExpandArg = (arg: FieldExpr): boolean => {
            // A 1-arg fixed-arity validator throws on 0 or 2+ expanded args, so a normal return
            // proves a dotted/dynamic single argument produced exactly one value.
            if (!isFixedSingleArgValidator && (arg.kind === 'dotted_access' || arg.kind === 'dynamic_field')) return true
            if (arg.kind !== 'indexed_access') return false
            if (arg.indexKind === 'brace') return true
            if (arg.indexKind === 'paren' && arg.trailingSegments.length > 0) return true
            return arg.trailingSegments.some(seg => seg.kind === 'index' && seg.indexKind === 'brace')
        }
        if (typeof fn !== 'object' || fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation || fn.outputParams.length > 0 ||
            active.has(fn) || active.size >= 8 || call.args.some(mayExpandArg)) return []
        const seen = new Set(active).add(fn)
        const written = new Set<string>(fn.nestedMutatedVars)
        collectWrittenVarsInStmts(fn.statements, written)
        const facts: Fact[] = []
        const aliases = new Map<string, Fact>()
        const arg = (name: string): FieldExpr | undefined => {
            const idx = fn.inputParams.indexOf(name)
            return idx >= 0 && !written.has(name) && isTrackableLocalVar(fn, name) ? call.args[idx] : undefined
        }
        const builtin = (name: string): boolean =>
            this.calls.getBound(fn, name) === 'external' && !this.calls.isBuiltinShadowedInWorkspace(fn, name)
        const requireStruct = (e: FieldExpr): void => {
            if (e.kind !== 'call' || e.calleeName !== 'isstruct' || e.args.length !== 1 || !builtin('isstruct')) return
            const ref = reference(e.args[0])
            if (ref != null) {
                const root = aliases.get(ref.name)
                facts.push(root == null ? ref : { name: root.name, path: [...root.path, ...ref.path] })
            }
        }
        for (const stmt of fn.statements) {
            if (stmt.kind === 'assign' && stmt.lhs.kind === 'var' && !fn.inputParams.includes(stmt.lhs.name) &&
                isTrackableLocalVar(fn, stmt.lhs.name)) {
                const ref = reference(stmt.rhs)
                if (ref == null || arg(ref.name) == null) break
                aliases.set(stmt.lhs.name, ref)
            } else if (stmt.kind === 'expr' && stmt.expr.kind === 'call') {
                const inner = stmt.expr
                const target = this.calls.getBound(fn, inner.calleeName)
                if (typeof target !== 'object') continue
                if (target.statements.length === 1 && !target.hasSelfWorkspaceMutation && !target.hasCallerWorkspaceMutation) {
                    const guard = this.throwsUnless(target, target.statements[0])
                    const condition = inner.args[0]
                    if (guard?.kind === 'unary_not' && guard.operand.kind === 'var' &&
                        guard.operand.name === target.inputParams[0] && condition != null) {
                        if (condition.kind === 'short_circuit' && condition.operator === '&&') condition.operands.forEach(requireStruct)
                        else requireStruct(condition)
                    }
                }
                facts.push(...this.inspect(fn, inner, seen))
            } else if (stmt.kind === 'branch' && stmt.branchKind === 'switch') {
                const test = stmt.switchExpr
                const input = test?.kind === 'call' && test.calleeName === 'string' && test.args.length === 1 && builtin('string')
                    ? test.args[0]
                    : test
                const actual = input?.kind === 'var' ? arg(input.name) : undefined
                if (actual?.kind !== 'literal' || actual.stringValue == null) break
                for (const branch of stmt.branches) {
                    const key = branch.condExpr
                    if (key?.kind !== 'literal' || key.stringValue == null) break
                    if (key.stringValue !== actual.stringValue) continue
                    const first = branch.body[0]
                    if (first?.kind === 'expr' && first.expr.kind === 'call') facts.push(...this.inspect(fn, first.expr, seen))
                    break
                }
                break
            } else {
                const condition = this.throwsUnless(fn, stmt)
                if (condition == null) break
                const tests = condition.kind === 'short_circuit' && condition.operator === '||' ? condition.operands : [condition]
                for (const test of tests) if (test.kind === 'unary_not') requireStruct(test.operand)
            }
        }
        const results: Fact[] = []
        for (const fact of facts) {
            const actual = arg(fact.name)
            const ref = reference(actual)
            if (ref != null) results.push({ name: ref.name, path: [...ref.path, ...fact.path] })
        }
        return results
    }
}
