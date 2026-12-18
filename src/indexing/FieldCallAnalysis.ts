// Copyright 2026 The MathWorks, Inc.

import PathResolver from '../providers/navigation/PathResolver'
import {
    AssignLhsTarget,
    classifyBoundPersistentVars,
    FieldCallExpr,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    parseStaticRowStringArrayLiterals,
    reanalyzeFieldScope,
    ScopeFieldIR
} from './FieldPathExtractor'

export type FieldCallTarget = ScopeFieldIR | 'external' | 'ambiguous'

export interface FieldCallAnalysisDependencies {
    readonly pathResolver: Pick<PathResolver, 'resolvePathDetailed'>
    readonly isUriInWorkspace: (uri: string) => boolean
}

interface BlockThrowOutcome {
    readonly alwaysThrows: boolean
    readonly mayReturn: boolean
    readonly mayBreakOrContinue: boolean
}

/** Resolved calls and definite-throw facts owned by one field-analysis attempt. */
export class FieldCallAnalysis {
    private selectedScopes: ReadonlyMap<string, ScopeFieldIR> = new Map()
    private readonly resolvedCalls = new Map<string, FieldCallTarget>()
    private readonly shadowedWorkspaceBuiltins = new Set<string>()
    private readonly alwaysThrowsScopes = new Set<string>()
    private readonly throwDependents = new Map<string, Set<string>>()
    private evaluatingThrowScope: string | null = null

    private constructor (
        private readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>,
        private readonly workspaceResolvableNamesLower: ReadonlySet<string>,
        private readonly deps: FieldCallAnalysisDependencies
    ) {}

    static async create (
        fileIRs: ReadonlyMap<string, FileFieldPathIR>,
        scopes: ReadonlyMap<string, ScopeFieldIR>,
        workspaceResolvableNamesLower: ReadonlySet<string>,
        deps: FieldCallAnalysisDependencies
    ): Promise<FieldCallAnalysis> {
        const analysis = new FieldCallAnalysis(fileIRs, workspaceResolvableNamesLower, deps)
        await analysis.resolveCalls(scopes)
        analysis.selectedScopes = analysis.selectBoundScopes(scopes)
        analysis.rebindResolvedTargets()
        analysis.computeAlwaysThrows(analysis.selectedScopes)
        analysis.selectedScopes = analysis.classifyPersistentScopes(analysis.selectedScopes)
        analysis.rebindResolvedTargets()
        return analysis
    }

    get boundScopes (): ReadonlyMap<string, ScopeFieldIR> {
        return this.selectedScopes
    }

    private rebindResolvedTargets (): void {
        for (const [key, target] of this.resolvedCalls) {
            if (target !== 'external' && target !== 'ambiguous') {
                this.resolvedCalls.set(key, this.selectedScopes.get(target.scopeKey) ?? target)
            }
        }
    }

    private classifyPersistentScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, ScopeFieldIR> {
        const classified = new Map<string, ScopeFieldIR>()
        for (const scope of scopes.values()) {
            if (scope.persistentVars.size === 0) {
                classified.set(scope.scopeKey, scope)
                continue
            }
            const persistentClassifications = classifyBoundPersistentVars(scope, {
                isAlwaysThrowExpr: expr => this.isPersistentGuardExitExpr(scope, expr),
                isEmptyGuard: expr => expr.kind === 'call' && expr.calleeName === 'isempty' && !this.isBuiltinShadowedInWorkspace(scope, 'isempty')
            })
            classified.set(scope.scopeKey, { ...scope, persistentClassifications })
        }
        return classified
    }

    private isPersistentGuardExitExpr (scope: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            const calleeName = expr.calleeName
            if (
                (calleeName === 'error' || calleeName === 'rethrow' || calleeName === 'assert') &&
                !this.isBuiltinShadowedInWorkspace(scope, calleeName)
            ) {
                return true
            }
            return this.isResolvedAlwaysThrow(this.get(scope, calleeName))
        }
        if (
            expr.kind === 'var' &&
            !scope.localVarNames.has(expr.name) &&
            !scope.globalVars.has(expr.name) &&
            !scope.persistentVars.has(expr.name)
        ) {
            return this.isResolvedAlwaysThrow(this.get(scope, expr.name))
        }
        return false
    }

    bindFile (fileIR: FileFieldPathIR): FileFieldPathIR {
        const scopes = fileIR.scopes.map(scope => this.selectedScopes.get(scope.scopeKey) ?? scope)
        return {
            ...fileIR,
            scopes,
            scopesByKey: new Map(scopes.map(scope => [scope.scopeKey, scope]))
        }
    }

    get (callerScope: ScopeFieldIR, calleeName: string): FieldCallTarget | undefined {
        return this.resolvedCalls.get(FieldCallAnalysis.key(callerScope, calleeName))
    }

    isBuiltinShadowedInWorkspace (sc: ScopeFieldIR, builtinName: string): boolean {
        if (sc.shadowedBuiltins.has(builtinName)) {
            return true
        }
        if (this.shadowedWorkspaceBuiltins.has(FieldCallAnalysis.key(sc, builtinName))) {
            return true
        }
        const resolved = this.get(sc, builtinName)
        return resolved != null && resolved !== 'external'
    }

    isDirectAlwaysThrowExpr (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            const cname = expr.calleeName
            if ((cname === 'error' || cname === 'rethrow') && !this.isBuiltinShadowedInWorkspace(sc, cname)) {
                return true
            }
            const resolved = this.get(sc, cname)
            return this.isResolvedAlwaysThrow(resolved)
        }
        if (
            expr.kind === 'var' &&
            !sc.localVarNames.has(expr.name) &&
            !sc.globalVars.has(expr.name) &&
            !sc.persistentVars.has(expr.name)
        ) {
            const resolved = this.get(sc, expr.name)
            return this.isResolvedAlwaysThrow(resolved)
        }
        return false
    }

    private isResolvedAlwaysThrow (resolved: FieldCallTarget | undefined): boolean {
        if (resolved == null || resolved === 'external' || resolved === 'ambiguous') {
            return false
        }
        if (this.alwaysThrowsScopes.has(resolved.scopeKey)) {
            return true
        }
        if (this.evaluatingThrowScope != null) {
            let callers = this.throwDependents.get(resolved.scopeKey)
            if (callers == null) {
                callers = new Set<string>()
                this.throwDependents.set(resolved.scopeKey, callers)
            }
            callers.add(this.evaluatingThrowScope)
        }
        return false
    }

    private static key (callerScope: ScopeFieldIR, calleeName: string): string {
        return `${callerScope.scopeKey}|${calleeName}`
    }

    private async resolveCalls (scopes: ReadonlyMap<string, ScopeFieldIR>): Promise<void> {
        for (const sc of scopes.values()) {
            const names = new Set<string>()
            this.collectCallsInStmts(sc.statements, sc.localVarNames, names)
            for (const name of names) {
                const resolved = await this.resolveCallTarget(sc, name)
                this.resolvedCalls.set(FieldCallAnalysis.key(sc, name), resolved)
            }
        }
    }

    private async resolveCallTarget (callerScope: ScopeFieldIR, calleeName: string): Promise<FieldCallTarget> {
        const fileScopes = this.fileIRs.get(callerScope.fileKey)?.scopes ?? []

        if (!calleeName.includes('.')) {
            const nestedMatch = fileScopes.find(s => s.parentScopeKey === callerScope.scopeKey && s.shortName === calleeName)
            if (nestedMatch != null) {
                return nestedMatch
            }
            if (callerScope.parentScopeKey != null) {
                const siblingNested = fileScopes.find(s => s.parentScopeKey === callerScope.parentScopeKey && s.shortName === calleeName)
                if (siblingNested != null) {
                    return siblingNested
                }
            }
            const localMatch = fileScopes.find(s => s.parentScopeKey == null && !s.isScriptGlobal && !s.isClassMethod && s.shortName === calleeName)
            if (localMatch != null) {
                return localMatch
            }
        }

        const cacheKey = FieldCallAnalysis.key(callerScope, calleeName)
        const imports = callerScope.importTable.getScopeImports()
        const parts = calleeName.split('.')
        const candidateExprs: string[] = []
        const exact = imports.exactByAlias.get(parts[0])
        if (exact != null) {
            candidateExprs.push(parts.length > 1 ? `${exact}.${parts.slice(1).join('.')}` : exact)
        } else {
            if (imports.wildcardPrefixes.length > 0) {
                for (const prefix of imports.wildcardPrefixes) {
                    candidateExprs.push(`${prefix}.${calleeName}`)
                }
            }
            candidateExprs.push(calleeName)
        }

        const resolvedTargets: ScopeFieldIR[] = []
        const seenScopeKeys = new Set<string>()
        for (const expr of candidateExprs) {
            const exprParts = expr.split('.')
            const lastLower = exprParts[exprParts.length - 1].toLowerCase()
            const prevLower = exprParts.length >= 2 ? exprParts[exprParts.length - 2].toLowerCase() : null
            if (
                !this.workspaceResolvableNamesLower.has(lastLower) &&
                (prevLower == null || !this.workspaceResolvableNamesLower.has(prevLower))
            ) {
                continue
            }
            const res = await this.deps.pathResolver.resolvePathDetailed(expr, callerScope.uri, '')
            if (res.status === 'error') {
                this.shadowedWorkspaceBuiltins.add(cacheKey)
                continue
            }
            if (res.status === 'resolved' && this.deps.isUriInWorkspace(res.uri)) {
                this.shadowedWorkspaceBuiltins.add(cacheKey)
                const targetFileScopes = this.fileIRs.get(res.canonicalKey)?.scopes ?? []
                const primary = targetFileScopes.find(s => s.isPrimaryFunction)
                if (primary != null && !seenScopeKeys.has(primary.scopeKey)) {
                    seenScopeKeys.add(primary.scopeKey)
                    resolvedTargets.push(primary)
                    continue
                }
                const lastSeg = expr.split('.').pop()
                if (lastSeg != null) {
                    const staticMethod = targetFileScopes.find(s => s.isClassMethod && s.isStaticMethod && s.shortName === lastSeg)
                    if (staticMethod != null && !seenScopeKeys.has(staticMethod.scopeKey)) {
                        seenScopeKeys.add(staticMethod.scopeKey)
                        resolvedTargets.push(staticMethod)
                    }
                }
            }
        }

        if (resolvedTargets.length === 1) {
            return resolvedTargets[0]
        }
        return resolvedTargets.length > 1 ? 'ambiguous' : 'external'
    }

    private collectCallsInExpr (expr: FieldExpr, localVars: ReadonlySet<string>, out: Set<string>): void {
        if ('originalCall' in expr && expr.originalCall != null) {
            out.add(expr.originalCall.calleeName)
            for (const arg of expr.originalCall.args) {
                this.collectCallsInExpr(arg, localVars, out)
            }
            return
        }
        switch (expr.kind) {
            case 'var':
                if (!localVars.has(expr.name)) {
                    out.add(expr.name)
                }
                break
            case 'call':
                out.add(expr.calleeName)
                for (const a of expr.args) {
                    this.collectCallsInExpr(a, localVars, out)
                }
                break
            case 'dynamic_field':
                this.collectCallsInExpr(expr.base, localVars, out)
                this.collectCallsInExpr(expr.keyExpr, localVars, out)
                break
            case 'indexed_access':
                this.collectCallsInExpr(expr.base, localVars, out)
                for (const idx of expr.indexExprs) {
                    this.collectCallsInExpr(idx, localVars, out)
                }
                for (const seg of expr.trailingSegments) {
                    if (seg.kind === 'dynamic') {
                        this.collectCallsInExpr(seg.keyExpr, localVars, out)
                    } else if (seg.kind === 'index') {
                        for (const idx of seg.indexExprs) {
                            this.collectCallsInExpr(idx, localVars, out)
                        }
                    }
                }
                break
            case 'struct_literal':
                for (const e of expr.entries) {
                    this.collectCallsInExpr(e.value, localVars, out)
                }
                for (const dk of expr.dynamicKeyExprs) {
                    this.collectCallsInExpr(dk, localVars, out)
                }
                if (expr.conversionArg != null) {
                    this.collectCallsInExpr(expr.conversionArg, localVars, out)
                }
                break
            case 'isfield':
            case 'rmfield':
                this.collectCallsInExpr(expr.base, localVars, out)
                if (expr.dynamicKey != null) {
                    this.collectCallsInExpr(expr.dynamicKey, localVars, out)
                }
                break
            case 'fieldnames':
                this.collectCallsInExpr(expr.base, localVars, out)
                break
            case 'setfield':
            case 'getfield':
            case 'orderfields':
                for (const a of expr.allArgs) {
                    this.collectCallsInExpr(a, localVars, out)
                }
                break
            case 'cell_literal':
                for (const el of expr.elements) {
                    this.collectCallsInExpr(el, localVars, out)
                }
                break
            case 'short_circuit':
                for (const op of expr.operands) {
                    this.collectCallsInExpr(op, localVars, out)
                }
                break
            case 'unary_not':
                this.collectCallsInExpr(expr.operand, localVars, out)
                break
            case 'composite':
                for (const s of expr.subExprs) {
                    this.collectCallsInExpr(s, localVars, out)
                }
                break
            case 'anonymous_func':
                this.collectCallsInExpr(expr.bodyExpr, localVars, out)
                break
            default:
                break
        }
    }

    private collectCallsInTarget (lhs: AssignLhsTarget, localVars: ReadonlySet<string>, out: Set<string>): void {
        if (lhs.kind === 'dynamic_field') {
            this.collectCallsInExpr(lhs.keyExpr, localVars, out)
            for (const te of lhs.trailingExprs ?? []) {
                this.collectCallsInExpr(te, localVars, out)
            }
        } else if (lhs.kind === 'indexed') {
            for (const idx of lhs.indexExprs) {
                this.collectCallsInExpr(idx, localVars, out)
            }
        }
    }

    private collectCallsInStmts (stmts: readonly FieldStmt[], localVars: ReadonlySet<string>, out: Set<string>): void {
        for (const s of stmts) {
            if (s.kind === 'assign') {
                this.collectCallsInTarget(s.lhs, localVars, out)
                this.collectCallsInExpr(s.rhs, localVars, out)
            } else if (s.kind === 'multi_assign') {
                for (const t of s.targets) {
                    this.collectCallsInTarget(t, localVars, out)
                }
                this.collectCallsInExpr(s.rhs, localVars, out)
            } else if (s.kind === 'expr') {
                this.collectCallsInExpr(s.expr, localVars, out)
            } else if (s.kind === 'branch') {
                if (s.switchExpr != null) {
                    this.collectCallsInExpr(s.switchExpr, localVars, out)
                }
                for (const b of s.branches) {
                    if (b.condExpr != null) {
                        this.collectCallsInExpr(b.condExpr, localVars, out)
                    }
                    this.collectCallsInStmts(b.body, localVars, out)
                }
            } else if (s.kind === 'loop') {
                if (s.iterOrCondExpr != null) {
                    this.collectCallsInExpr(s.iterOrCondExpr, localVars, out)
                }
                if (s.loopKind === 'for' && s.isParfor !== true && s.loopVar != null) {
                    out.add('char')
                    out.add('string')
                }
                this.collectCallsInStmts(s.body, localVars, out)
            } else if (s.kind === 'try_catch') {
                this.collectCallsInStmts(s.tryBody, localVars, out)
                if (s.catchBody != null) {
                    this.collectCallsInStmts(s.catchBody, localVars, out)
                }
            } else if (s.kind === 'struct_merge') {
                this.collectCallsInExpr(s.srcExpr, localVars, out)
                for (const b of s.requiredBuiltins) {
                    out.add(b)
                }
                this.collectCallsInStmts(s.fallbackStmts, localVars, out)
            }
        }
    }

    private selectBoundScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, ScopeFieldIR> {
        const selected = new Map<string, ScopeFieldIR>()
        for (const scope of scopes.values()) {
            const statements = this.selectStatements(scope, scope.statements)
            selected.set(scope.scopeKey, statements === scope.statements ? scope : reanalyzeFieldScope(scope, statements))
        }
        return selected
    }

    private selectCall (scope: ScopeFieldIR, call: FieldCallExpr): FieldCallExpr {
        const args = this.selectExprs(scope, call.args)
        return args === call.args ? call : { ...call, args }
    }

    private selectExprs (scope: ScopeFieldIR, exprs: readonly FieldExpr[]): readonly FieldExpr[] {
        let changed = false
        const selected = exprs.map(expr => {
            const next = this.selectExpr(scope, expr)
            changed ||= next !== expr
            return next
        })
        return changed ? selected : exprs
    }

    private selectExpr (scope: ScopeFieldIR, expr: FieldExpr): FieldExpr {
        if ('originalCall' in expr && expr.originalCall != null && this.get(scope, expr.originalCall.calleeName) !== 'external') {
            return this.selectCall(scope, expr.originalCall)
        }

        switch (expr.kind) {
            case 'call':
                return this.selectCall(scope, expr)
            case 'struct_literal': {
                let entriesChanged = false
                const entries = expr.entries.map(entry => {
                    const value = this.selectExpr(scope, entry.value)
                    entriesChanged ||= value !== entry.value
                    return entriesChanged && value !== entry.value ? { ...entry, value } : entry
                })
                const dynamicKeyExprs = this.selectExprs(scope, expr.dynamicKeyExprs)
                const conversionArg = expr.conversionArg != null ? this.selectExpr(scope, expr.conversionArg) : undefined
                if (!entriesChanged && dynamicKeyExprs === expr.dynamicKeyExprs && conversionArg === expr.conversionArg) {
                    return expr
                }
                let shape = expr.shape
                let shapeReason = expr.shapeReason
                if (shape === 'scalar' && entries.some((entry, index) => entry.value !== expr.entries[index].value && entry.value.kind === 'call')) {
                    shape = 'unknown_cell'
                    shapeReason = 'A resolved workspace override is not statically proven to return a non-cell value.'
                }
                return { ...expr, entries, dynamicKeyExprs, conversionArg, shape, shapeReason }
            }
            case 'isfield':
            case 'rmfield': {
                const base = this.selectExpr(scope, expr.base)
                const dynamicKey = expr.dynamicKey != null ? this.selectExpr(scope, expr.dynamicKey) : undefined
                return base === expr.base && dynamicKey === expr.dynamicKey ? expr : { ...expr, base, dynamicKey }
            }
            case 'fieldnames': {
                const base = this.selectExpr(scope, expr.base)
                return base === expr.base ? expr : { ...expr, base }
            }
            case 'setfield':
            case 'getfield':
            case 'orderfields': {
                const allArgs = this.selectExprs(scope, expr.allArgs)
                if (allArgs === expr.allArgs) {
                    return expr
                }
                const base = allArgs[0]
                if (expr.kind === 'orderfields') {
                    return { ...expr, allArgs, base }
                }
                if (expr.kind === 'setfield') {
                    return { ...expr, allArgs, base, valueExpr: allArgs[allArgs.length - 1] }
                }
                return { ...expr, allArgs, base }
            }
            case 'dynamic_field': {
                const base = this.selectExpr(scope, expr.base)
                const keyExpr = this.selectExpr(scope, expr.keyExpr)
                return base === expr.base && keyExpr === expr.keyExpr ? expr : { ...expr, base, keyExpr }
            }
            case 'indexed_access': {
                const base = this.selectExpr(scope, expr.base)
                const indexExprs = this.selectExprs(scope, expr.indexExprs)
                let trailingChanged = false
                const trailingSegments = expr.trailingSegments.map(segment => {
                    if (segment.kind === 'dynamic') {
                        const keyExpr = this.selectExpr(scope, segment.keyExpr)
                        trailingChanged ||= keyExpr !== segment.keyExpr
                        return keyExpr === segment.keyExpr ? segment : { ...segment, keyExpr }
                    }
                    if (segment.kind === 'index') {
                        const indices = this.selectExprs(scope, segment.indexExprs)
                        trailingChanged ||= indices !== segment.indexExprs
                        return indices === segment.indexExprs ? segment : { ...segment, indexExprs: indices }
                    }
                    return segment
                })
                return base === expr.base && indexExprs === expr.indexExprs && !trailingChanged
                    ? expr
                    : { ...expr, base, indexExprs, trailingSegments }
            }
            case 'cell_literal': {
                const elements = this.selectExprs(scope, expr.elements)
                return elements === expr.elements ? expr : { ...expr, elements }
            }
            case 'anonymous_func': {
                const bodyExpr = this.selectExpr(scope, expr.bodyExpr)
                return bodyExpr === expr.bodyExpr ? expr : { ...expr, bodyExpr }
            }
            case 'short_circuit': {
                const operands = this.selectExprs(scope, expr.operands)
                return operands === expr.operands ? expr : { ...expr, operands }
            }
            case 'unary_not': {
                const operand = this.selectExpr(scope, expr.operand)
                return operand === expr.operand ? expr : { ...expr, operand }
            }
            case 'composite': {
                const subExprs = this.selectExprs(scope, expr.subExprs)
                return subExprs === expr.subExprs ? expr : { ...expr, subExprs }
            }
            default:
                return expr
        }
    }

    private selectTarget (scope: ScopeFieldIR, target: AssignLhsTarget): AssignLhsTarget {
        if (target.kind === 'dynamic_field') {
            const keyExpr = this.selectExpr(scope, target.keyExpr)
            const trailingExprs = target.trailingExprs != null ? this.selectExprs(scope, target.trailingExprs) : undefined
            return keyExpr === target.keyExpr && trailingExprs === target.trailingExprs
                ? target
                : { ...target, keyExpr, trailingExprs }
        }
        if (target.kind === 'indexed') {
            const indexExprs = this.selectExprs(scope, target.indexExprs)
            return indexExprs === target.indexExprs ? target : { ...target, indexExprs }
        }
        return target
    }

    private selectStatements (scope: ScopeFieldIR, statements: readonly FieldStmt[]): readonly FieldStmt[] {
        let changed = false
        const selected: FieldStmt[] = []
        for (const statement of statements) {
            const next = this.selectStatement(scope, statement)
            changed ||= next.length !== 1 || next[0] !== statement
            selected.push(...next)
        }
        return changed ? selected : statements
    }

    private selectStatement (scope: ScopeFieldIR, statement: FieldStmt): readonly FieldStmt[] {
        switch (statement.kind) {
            case 'assign': {
                const lhs = this.selectTarget(scope, statement.lhs)
                const rhs = this.selectExpr(scope, statement.rhs)
                return [lhs === statement.lhs && rhs === statement.rhs ? statement : { ...statement, lhs, rhs }]
            }
            case 'multi_assign': {
                let targetsChanged = false
                const targets = statement.targets.map(target => {
                    const next = this.selectTarget(scope, target)
                    targetsChanged ||= next !== target
                    return next
                })
                const rhs = this.selectExpr(scope, statement.rhs)
                return [!targetsChanged && rhs === statement.rhs ? statement : { ...statement, targets, rhs }]
            }
            case 'expr': {
                const expr = this.selectExpr(scope, statement.expr)
                return [expr === statement.expr ? statement : { ...statement, expr }]
            }
            case 'branch': {
                const switchExpr = statement.switchExpr != null ? this.selectExpr(scope, statement.switchExpr) : undefined
                let branchesChanged = false
                const branches = statement.branches.map(branch => {
                    const condExpr = branch.condExpr != null ? this.selectExpr(scope, branch.condExpr) : undefined
                    const body = this.selectStatements(scope, branch.body)
                    branchesChanged ||= condExpr !== branch.condExpr || body !== branch.body
                    return condExpr === branch.condExpr && body === branch.body ? branch : { ...branch, condExpr, body }
                })
                return [switchExpr === statement.switchExpr && !branchesChanged ? statement : { ...statement, switchExpr, branches }]
            }
            case 'loop': {
                const iterOrCondExpr = statement.iterOrCondExpr != null ? this.selectExpr(scope, statement.iterOrCondExpr) : undefined
                const body = this.selectStatements(scope, statement.body)
                return [iterOrCondExpr === statement.iterOrCondExpr && body === statement.body
                    ? statement
                    : { ...statement, iterOrCondExpr, body }]
            }
            case 'try_catch': {
                const tryBody = this.selectStatements(scope, statement.tryBody)
                const catchBody = statement.catchBody != null ? this.selectStatements(scope, statement.catchBody) : undefined
                return [tryBody === statement.tryBody && catchBody === statement.catchBody
                    ? statement
                    : { ...statement, tryBody, catchBody }]
            }
            case 'struct_merge': {
                const fallbackStmts = this.selectStatements(scope, statement.fallbackStmts)
                if (statement.requiredBuiltins.some(name => this.isBuiltinShadowedInWorkspace(scope, name))) {
                    return fallbackStmts
                }
                const srcExpr = this.selectExpr(scope, statement.srcExpr)
                return [srcExpr === statement.srcExpr && fallbackStmts === statement.fallbackStmts
                    ? statement
                    : { ...statement, srcExpr, fallbackStmts }]
            }
            default:
                return [statement]
        }
    }

    private computeAlwaysThrows (scopes: ReadonlyMap<string, ScopeFieldIR>): void {
        const queue: ScopeFieldIR[] = []
        const queued = new Set<string>()
        for (const sc of scopes.values()) {
            if (!sc.isScriptGlobal && !this.alwaysThrowsScopes.has(sc.scopeKey)) {
                queue.push(sc)
                queued.add(sc.scopeKey)
            }
        }

        for (let index = 0; index < queue.length; index++) {
            const sc = queue[index]
            queued.delete(sc.scopeKey)
            if (this.alwaysThrowsScopes.has(sc.scopeKey)) {
                continue
            }

            this.evaluatingThrowScope = sc.scopeKey
            let alwaysThrows = false
            try {
                alwaysThrows = this.analyzeBlockThrowOutcome(sc, sc.statements).alwaysThrows
            } finally {
                this.evaluatingThrowScope = null
            }
            if (!alwaysThrows) {
                continue
            }

            this.alwaysThrowsScopes.add(sc.scopeKey)
            for (const callerKey of this.throwDependents.get(sc.scopeKey) ?? []) {
                const caller = scopes.get(callerKey)
                if (caller != null && !this.alwaysThrowsScopes.has(callerKey) && !queued.has(callerKey)) {
                    queue.push(caller)
                    queued.add(callerKey)
                }
            }
        }
        this.throwDependents.clear()
    }

    private analyzeBlockThrowOutcome (sc: ScopeFieldIR, stmts: readonly FieldStmt[]): BlockThrowOutcome {
        let sawMayReturn = false
        let sawMayBreakOrContinue = false
        for (const stmt of stmts) {
            if (stmt.kind === 'return') {
                return { alwaysThrows: false, mayReturn: true, mayBreakOrContinue: sawMayBreakOrContinue }
            }
            if (stmt.kind === 'break' || stmt.kind === 'continue') {
                return { alwaysThrows: false, mayReturn: sawMayReturn, mayBreakOrContinue: true }
            }
            if (stmt.kind === 'expr' && this.isDirectAlwaysThrowExpr(sc, stmt.expr)) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if ((stmt.kind === 'assign' || stmt.kind === 'multi_assign') && this.isDirectAlwaysThrowExpr(sc, stmt.rhs)) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if (stmt.kind === 'struct_merge' && stmt.requiredBuiltins.some(b => this.isBuiltinShadowedInWorkspace(sc, b))) {
                const fbOutcome = this.analyzeBlockThrowOutcome(sc, stmt.fallbackStmts)
                if (fbOutcome.alwaysThrows) {
                    return {
                        alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                        mayReturn: sawMayReturn || fbOutcome.mayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue || fbOutcome.mayBreakOrContinue
                    }
                }
                if (fbOutcome.mayReturn) {
                    sawMayReturn = true
                }
                if (fbOutcome.mayBreakOrContinue) {
                    sawMayBreakOrContinue = true
                }
            } else if (stmt.kind === 'branch') {
                const bOutcomes = stmt.branches.map(b => this.analyzeBlockThrowOutcome(sc, b.body))
                const branchAlwaysThrows = stmt.hasElseOrOtherwise && bOutcomes.length > 0 && bOutcomes.every(o => o.alwaysThrows)
                const branchMayReturn = bOutcomes.some(o => o.mayReturn)
                const branchMayBreakOrContinue = bOutcomes.some(o => o.mayBreakOrContinue)
                if (branchAlwaysThrows) {
                    return {
                        alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                        mayReturn: sawMayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue
                    }
                }
                if (branchMayReturn) {
                    sawMayReturn = true
                }
                if (branchMayBreakOrContinue) {
                    sawMayBreakOrContinue = true
                }
            } else if (stmt.kind === 'loop') {
                const bodyOutcome = this.analyzeBlockThrowOutcome(sc, stmt.body)
                if (stmt.loopKind === 'for' && stmt.isParfor !== true && stmt.iterOrCondExpr != null) {
                    const staticKeys = parseStaticRowStringArrayLiterals(stmt.iterOrCondExpr)
                    if (
                        staticKeys != null &&
                        staticKeys.length >= 1 &&
                        bodyOutcome.alwaysThrows &&
                        !bodyOutcome.mayReturn &&
                        !bodyOutcome.mayBreakOrContinue
                    ) {
                        return {
                            alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                            mayReturn: sawMayReturn,
                            mayBreakOrContinue: sawMayBreakOrContinue
                        }
                    }
                }
                if (bodyOutcome.mayReturn) {
                    sawMayReturn = true
                }
            } else if (stmt.kind === 'try_catch') {
                const tryOutcome = this.analyzeBlockThrowOutcome(sc, stmt.tryBody)
                const catchOutcome = stmt.catchBody != null ? this.analyzeBlockThrowOutcome(sc, stmt.catchBody) : null
                if (tryOutcome.alwaysThrows && catchOutcome?.alwaysThrows === true) {
                    return {
                        alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                        mayReturn: sawMayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue
                    }
                }
                if (tryOutcome.mayReturn || catchOutcome?.mayReturn === true) {
                    sawMayReturn = true
                }
                if (tryOutcome.mayBreakOrContinue || catchOutcome?.mayBreakOrContinue === true) {
                    sawMayBreakOrContinue = true
                }
            }
        }
        return { alwaysThrows: false, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
    }
}
