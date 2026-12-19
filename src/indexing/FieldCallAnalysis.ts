// Copyright 2026 The MathWorks, Inc.

import PathResolver from '../providers/navigation/PathResolver'
import { FieldCallSelection } from './FieldCallSelection'
import {
    AssignLhsTarget,
    BoundScopeFieldIR,
    classifyBoundPersistentVars,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    ScopeFieldIR
} from './FieldPathExtractor'
import {
    alwaysThrowsOutcome,
    analyzeExprLogicalOutcome,
    analyzeOrderedBranches,
    FieldBlockExitFacts,
    LogicalOutcome,
    staticFieldValue,
    someAssignmentTargetExpr,
    someFieldExprChild,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'
import { analyzeForLoopIteration } from './FieldLoopExecution'

export type FieldCallTarget = ScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'
export type BoundFieldCallTarget = BoundScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'
type BoundCallEffect = 'guaranteed_throw' | 'possible_throw' | 'normal_return'

export interface FieldCallAnalysisDependencies {
    readonly pathResolver: Pick<PathResolver, 'resolvePathDetailed'>
    readonly isUriInWorkspace: (uri: string) => boolean
}

/** Resolved calls and definite-throw facts owned by one field-analysis attempt. */
export class FieldCallAnalysis {
    private selectedScopes: ReadonlyMap<string, ScopeFieldIR> = new Map()
    private boundScopesByKey: ReadonlyMap<string, BoundScopeFieldIR> = new Map()
    private readonly resolvedCalls = new Map<string, FieldCallTarget>()
    private readonly shadowedWorkspaceBuiltins = new Set<string>()
    private readonly alwaysThrowsScopes = new Set<string>()
    private readonly throwDependents = new Map<string, Set<string>>()
    private readonly statementThrowCache = new WeakMap<ScopeFieldIR, WeakMap<FieldStmt, boolean>>()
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
        analysis.selectedScopes = new FieldCallSelection(analysis).selectScopes(scopes)
        analysis.computeAlwaysThrows(analysis.selectedScopes)
        analysis.boundScopesByKey = analysis.bindScopes(analysis.selectedScopes)
        return analysis
    }

    get boundScopes (): ReadonlyMap<string, BoundScopeFieldIR> {
        return this.boundScopesByKey
    }

    private bindScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, BoundScopeFieldIR> {
        const callerMutationScopes = new Set<string>()
        const baseMutationScopes = new Set<string>()
        for (const fileIR of this.fileIRs.values()) {
            for (const event of fileIR.dynamicDispatch.evalCalls) {
                if (event.isDirect || (event.kind !== 'evalin' && event.kind !== 'assignin')) {
                    continue
                }
                const targetScopes = event.targetsCallerOrDynamicWorkspace ? callerMutationScopes : baseMutationScopes
                targetScopes.add(event.scopeKey)
            }
        }

        const bound = new Map<string, BoundScopeFieldIR>()
        for (const scope of scopes.values()) {
            const persistentClassifications = scope.persistentVars.size === 0
                ? new Map()
                : classifyBoundPersistentVars(scope, {
                    isAlwaysThrowExpr: expr => this.isPersistentGuardExitExpr(scope, expr),
                    isEmptyGuard: expr => expr.kind === 'call' && expr.calleeName === 'isempty' && !this.isBuiltinShadowedInWorkspace(scope, 'isempty')
                })
            bound.set(scope.scopeKey, {
                ...scope,
                persistentClassifications,
                hasCallerWorkspaceMutation: callerMutationScopes.has(scope.scopeKey),
                hasBaseWorkspaceMutation: baseMutationScopes.has(scope.scopeKey)
            })
        }
        return bound
    }

    private classifyBoundCallEffect (
        scope: ScopeFieldIR,
        expr: Extract<FieldExpr, { kind: 'call' }>
    ): BoundCallEffect {
        const calleeName = expr.calleeName
        if (
            (calleeName === 'error' || calleeName === 'rethrow' || calleeName === 'assert') &&
            !this.isBuiltinShadowedInWorkspace(scope, calleeName)
        ) {
            if (calleeName !== 'assert') {
                return 'guaranteed_throw'
            }
            if (expr.args.length === 1) {
                const argument = staticFieldValue(expr.args[0])
                if (argument?.kind === 'logical') {
                    return argument.value ? 'normal_return' : 'guaranteed_throw'
                }
            }
            return 'possible_throw'
        }
        return this.isResolvedAlwaysThrow(this.get(scope, calleeName)) ? 'guaranteed_throw' : 'possible_throw'
    }

    private isUnboundVariableExpr (scope: ScopeFieldIR, expr: FieldExpr): expr is Extract<FieldExpr, { kind: 'var' }> {
        return expr.kind === 'var' &&
            !scope.localVarNames.has(expr.name) &&
            !scope.globalVars.has(expr.name) &&
            !scope.persistentVars.has(expr.name)
    }

    private isPersistentGuardExitExpr (scope: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            const calleeName = expr.calleeName
            if (
                (calleeName === 'error' || calleeName === 'rethrow' || calleeName === 'assert') &&
                !this.isBuiltinShadowedInWorkspace(scope, calleeName)
            ) {
                return this.classifyBoundCallEffect(scope, expr) !== 'normal_return'
            }
            return this.isResolvedAlwaysThrow(this.get(scope, calleeName))
        }
        if (this.isUnboundVariableExpr(scope, expr)) {
            return this.isResolvedAlwaysThrow(this.get(scope, expr.name))
        }
        return false
    }

    private lookupResolvedTarget<T extends ScopeFieldIR> (
        callerScope: ScopeFieldIR,
        calleeName: string,
        targets: ReadonlyMap<string, T>
    ): T | 'external' | 'ambiguous' | 'unavailable' | undefined {
        const target = this.resolvedCalls.get(FieldCallAnalysis.key(callerScope, calleeName))
        if (target == null || target === 'external' || target === 'ambiguous' || target === 'unavailable') {
            return target
        }
        return targets.get(target.scopeKey)
    }

    get (callerScope: ScopeFieldIR, calleeName: string): FieldCallTarget | undefined {
        return this.lookupResolvedTarget(callerScope, calleeName, this.selectedScopes)
    }

    getBound (callerScope: ScopeFieldIR, calleeName: string): BoundFieldCallTarget | undefined {
        return this.lookupResolvedTarget(callerScope, calleeName, this.boundScopesByKey)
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
            return this.classifyBoundCallEffect(sc, expr) === 'guaranteed_throw'
        }
        if (this.isUnboundVariableExpr(sc, expr)) {
            const resolved = this.get(sc, expr.name)
            return this.isResolvedAlwaysThrow(resolved)
        }
        return false
    }

    private analyzeExprOutcome (sc: ScopeFieldIR, expr: FieldExpr): LogicalOutcome {
        return analyzeExprLogicalOutcome(expr, target => this.isDirectAlwaysThrowExpr(sc, target))
    }

    private isMandatoryAlwaysThrowExpr (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        return alwaysThrowsOutcome(this.analyzeExprOutcome(sc, expr))
    }

    private isMandatoryAlwaysThrowTarget (sc: ScopeFieldIR, target: AssignLhsTarget): boolean {
        return someAssignmentTargetExpr(target, expr => this.isMandatoryAlwaysThrowExpr(sc, expr))
    }

    private isResolvedAlwaysThrow (resolved: FieldCallTarget | undefined): boolean {
        if (resolved == null || resolved === 'external' || resolved === 'ambiguous' || resolved === 'unavailable') {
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
        let sawUnavailableWorkspaceTarget = false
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
                if (primary != null) {
                    if (!seenScopeKeys.has(primary.scopeKey)) {
                        seenScopeKeys.add(primary.scopeKey)
                        resolvedTargets.push(primary)
                    }
                    continue
                }
                const lastSeg = expr.split('.').pop()
                if (lastSeg != null) {
                    const staticMethod = targetFileScopes.find(s => s.isClassMethod && s.isStaticMethod && s.shortName === lastSeg)
                    if (staticMethod != null) {
                        if (!seenScopeKeys.has(staticMethod.scopeKey)) {
                            seenScopeKeys.add(staticMethod.scopeKey)
                            resolvedTargets.push(staticMethod)
                        }
                        continue
                    }
                }
                sawUnavailableWorkspaceTarget = true
            }
        }

        if (resolvedTargets.length === 1 && !sawUnavailableWorkspaceTarget) {
            return resolvedTargets[0]
        }
        if (resolvedTargets.length > 0) {
            return 'ambiguous'
        }
        return sawUnavailableWorkspaceTarget ? 'unavailable' : 'external'
    }

    private collectCallsInExpr (expr: FieldExpr, localVars: ReadonlySet<string>, out: Set<string>): void {
        if ('originalCall' in expr && expr.originalCall != null) {
            out.add(expr.originalCall.calleeName)
            for (const arg of expr.originalCall.args) {
                this.collectCallsInExpr(arg, localVars, out)
            }
            return
        }
        if (expr.kind === 'var') {
            if (!localVars.has(expr.name)) {
                out.add(expr.name)
            }
            return
        }
        if (expr.kind === 'call') {
            out.add(expr.calleeName)
        }
        if (expr.kind === 'anonymous_func') {
            const innerLocals = expr.params.length > 0
                ? new Set([...localVars, ...expr.params])
                : localVars
            this.collectCallsInExpr(expr.bodyExpr, innerLocals, out)
            return
        }
        someFieldExprChild(expr, child => {
            this.collectCallsInExpr(child, localVars, out)
            return false
        })
    }

    private collectCallsInTarget (lhs: AssignLhsTarget, localVars: ReadonlySet<string>, out: Set<string>): void {
        someAssignmentTargetExpr(lhs, expr => {
            this.collectCallsInExpr(expr, localVars, out)
            return false
        })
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
                this.collectCallsInStmts(s.catchBody, localVars, out)
            } else if (s.kind === 'struct_merge') {
                this.collectCallsInExpr(s.srcExpr, localVars, out)
                for (const b of s.requiredBuiltins) {
                    out.add(b)
                }
                this.collectCallsInStmts(s.fallbackStmts, localVars, out)
            }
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
            let allPathsThrow = false
            try {
                allPathsThrow = this.analyzeBlockThrowOutcome(sc, sc.statements).allPathsThrow
            } finally {
                this.evaluatingThrowScope = null
            }
            if (!allPathsThrow) {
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

    /** Conservatively establishes whether a statement provides an error edge into its nearest handler. */
    mayThrowStatement (sc: ScopeFieldIR, stmt: FieldStmt): boolean {
        let scopeCache = this.statementThrowCache.get(sc)
        if (scopeCache == null) {
            scopeCache = new WeakMap<FieldStmt, boolean>()
            this.statementThrowCache.set(sc, scopeCache)
        }
        const cached = scopeCache.get(stmt)
        if (cached != null) {
            return cached
        }
        const mayThrow = this.analyzeBlockThrowOutcome(sc, [stmt]).mayThrow
        scopeCache.set(stmt, mayThrow)
        return mayThrow
    }

    private isLiteralOnlyExpr (expr: FieldExpr): boolean {
        if (expr.kind === 'literal') {
            return true
        }
        if (expr.kind === 'composite') {
            return expr.subExprs.every(sub => this.isLiteralOnlyExpr(sub))
        }
        return expr.kind === 'unary_not' && this.isLiteralOnlyExpr(expr.operand)
    }

    private expressionMayThrow (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'literal' || expr.kind === 'anonymous_func') {
            return false
        }
        if (expr.kind === 'call' && this.classifyBoundCallEffect(sc, expr) === 'normal_return') {
            return expr.args.some(arg => this.expressionMayThrow(sc, arg))
        }
        if (expr.kind === 'var') {
            return this.isUnboundVariableExpr(sc, expr)
        }
        if (expr.kind === 'composite') {
            if (expr.integerRange != null) {
                return false
            }
            if (expr.matrixShape != null) {
                const allNumeric = expr.subExprs.every(sub => sub.kind === 'literal' && sub.scalarType === 'numeric_or_logical')
                const allChar = expr.subExprs.every(sub => sub.kind === 'literal' && sub.scalarType === 'string' && sub.quoteStyle === 'single')
                const allStrings = expr.subExprs.every(sub => sub.kind === 'literal' && sub.scalarType === 'string' && sub.quoteStyle === 'double')
                return !allNumeric && !allChar && !allStrings
            }
            return true
        }
        if (expr.kind === 'unary_not') {
            return !this.isLiteralOnlyExpr(expr)
        }
        if (expr.kind === 'short_circuit') {
            if (expr.evaluationContext === 'value' && expr.operator !== '&&' && expr.operator !== '||') {
                return expr.operands.some(operand => this.expressionMayThrow(sc, operand))
            }
            const isAnd = expr.operator === '&&' || expr.operator === '&'
            let mayThrow = false
            for (const operand of expr.operands) {
                const outcome = this.analyzeExprOutcome(sc, operand)
                mayThrow ||= this.expressionMayThrow(sc, operand)
                if (alwaysThrowsOutcome(outcome) || (isAnd ? !outcome.canBeTrue : !outcome.canBeFalse)) {
                    break
                }
            }
            return mayThrow
        }
        return true
    }

    private simpleStatementMayThrow (sc: ScopeFieldIR, stmt: FieldStmt): boolean {
        switch (stmt.kind) {
            case 'expr':
                return this.expressionMayThrow(sc, stmt.expr)
            case 'assign':
                return (stmt.lhs.kind !== 'var' && stmt.lhs.kind !== 'discard') || this.expressionMayThrow(sc, stmt.rhs)
            case 'multi_assign':
                return stmt.targets.some(target => target.kind !== 'var' && target.kind !== 'discard') || this.expressionMayThrow(sc, stmt.rhs)
            case 'struct_merge':
            case 'clear':
            case 'bare_load':
                return true
            default:
                return false
        }
    }

    private analyzeBlockThrowOutcome (sc: ScopeFieldIR, stmts: readonly FieldStmt[]): FieldBlockExitFacts {
        let sawNormalReturn = false
        let sawBreak = false
        let sawContinue = false
        let sawMayThrow = false
        const terminalOutcome = (allPathsThrow: boolean): FieldBlockExitFacts => ({
            allPathsThrow,
            canFallThrough: false,
            hasNormalReturn: sawNormalReturn,
            hasBreak: sawBreak,
            hasContinue: sawContinue,
            mayThrow: sawMayThrow
        })
        const alwaysThrowOutcome = (): FieldBlockExitFacts => {
            sawMayThrow = true
            return terminalOutcome(!sawNormalReturn && !sawBreak && !sawContinue)
        }
        for (const stmt of stmts) {
            if (stmt.kind === 'return') {
                sawNormalReturn = true
                return terminalOutcome(false)
            }
            if (stmt.kind === 'break') {
                sawBreak = true
                return terminalOutcome(false)
            }
            if (stmt.kind === 'continue') {
                sawContinue = true
                return terminalOutcome(false)
            }
            if (stmt.kind === 'expr' && this.isMandatoryAlwaysThrowExpr(sc, stmt.expr)) {
                return alwaysThrowOutcome()
            }
            if (stmt.kind === 'assign' && (
                this.isMandatoryAlwaysThrowTarget(sc, stmt.lhs) || this.isMandatoryAlwaysThrowExpr(sc, stmt.rhs)
            )) {
                return alwaysThrowOutcome()
            }
            if (stmt.kind === 'multi_assign' && (
                stmt.targets.some(target => this.isMandatoryAlwaysThrowTarget(sc, target)) ||
                this.isMandatoryAlwaysThrowExpr(sc, stmt.rhs)
            )) {
                return alwaysThrowOutcome()
            }
            if (stmt.kind === 'struct_merge' && this.isMandatoryAlwaysThrowExpr(sc, stmt.srcExpr)) {
                return alwaysThrowOutcome()
            } else if (stmt.kind === 'branch') {
                if (stmt.switchExpr != null) {
                    if (this.isMandatoryAlwaysThrowExpr(sc, stmt.switchExpr)) {
                        return alwaysThrowOutcome()
                    }
                    sawMayThrow ||= this.expressionMayThrow(sc, stmt.switchExpr)
                }
                const selector = staticFieldValue(stmt.switchExpr)
                const branch = analyzeOrderedBranches(
                    stmt,
                    () => undefined,
                    condition => {
                        const outcome = this.analyzeExprOutcome(sc, condition)
                        return { ...outcome, canThrow: outcome.canThrow || this.expressionMayThrow(sc, condition) }
                    },
                    body => this.analyzeBlockThrowOutcome(sc, body),
                    outcome => outcome,
                    selector
                )
                sawMayThrow ||= branch.exit.mayThrow
                if (branch.exit.allPathsThrow) {
                    return alwaysThrowOutcome()
                }
                sawNormalReturn ||= branch.exit.hasNormalReturn
                sawBreak ||= branch.exit.hasBreak
                sawContinue ||= branch.exit.hasContinue
                if (!branch.exit.canFallThrough) {
                    return terminalOutcome(false)
                }
            } else if (stmt.kind === 'loop') {
                const headerOutcome = stmt.iterOrCondExpr != null
                    ? this.analyzeExprOutcome(sc, stmt.iterOrCondExpr)
                    : UNKNOWN_LOGICAL_OUTCOME
                if (alwaysThrowsOutcome(headerOutcome)) {
                    return alwaysThrowOutcome()
                }
                if (stmt.iterOrCondExpr != null) {
                    sawMayThrow ||= this.expressionMayThrow(sc, stmt.iterOrCondExpr)
                }
                if (stmt.loopKind === 'while' && !headerOutcome.canBeTrue) {
                    continue
                }
                const iterationCount = stmt.loopKind === 'for' ? analyzeForLoopIteration(stmt).count : null
                if (iterationCount?.kind === 'exact' && iterationCount.value === 0) {
                    continue
                }
                const bodyOutcome = this.analyzeBlockThrowOutcome(sc, stmt.body)
                const certainEntry = stmt.loopKind === 'while'
                    ? !headerOutcome.canBeFalse
                    : iterationCount?.kind === 'positive' || (iterationCount?.kind === 'exact' && iterationCount.value > 0)
                sawMayThrow ||= bodyOutcome.mayThrow
                sawNormalReturn ||= bodyOutcome.hasNormalReturn
                if (certainEntry && bodyOutcome.allPathsThrow && !bodyOutcome.hasNormalReturn && !bodyOutcome.hasBreak && !bodyOutcome.hasContinue) {
                    return alwaysThrowOutcome()
                }
                if (certainEntry && !bodyOutcome.canFallThrough && !bodyOutcome.hasBreak && !bodyOutcome.hasContinue) {
                    return terminalOutcome(false)
                }
            } else if (stmt.kind === 'try_catch') {
                const tryOutcome = this.analyzeBlockThrowOutcome(sc, stmt.tryBody)
                sawNormalReturn ||= tryOutcome.hasNormalReturn
                sawBreak ||= tryOutcome.hasBreak
                sawContinue ||= tryOutcome.hasContinue
                let canFallThrough = tryOutcome.canFallThrough
                if (tryOutcome.mayThrow) {
                    const catchOutcome = this.analyzeBlockThrowOutcome(sc, stmt.catchBody)
                    sawNormalReturn ||= catchOutcome.hasNormalReturn
                    sawBreak ||= catchOutcome.hasBreak
                    sawContinue ||= catchOutcome.hasContinue
                    sawMayThrow ||= catchOutcome.mayThrow
                    canFallThrough ||= catchOutcome.canFallThrough
                    if (!canFallThrough && tryOutcome.allPathsThrow && catchOutcome.allPathsThrow) {
                        return alwaysThrowOutcome()
                    }
                }
                if (!canFallThrough) {
                    return terminalOutcome(false)
                }
            } else {
                sawMayThrow ||= this.simpleStatementMayThrow(sc, stmt)
            }
        }
        return {
            allPathsThrow: false,
            canFallThrough: true,
            hasNormalReturn: sawNormalReturn,
            hasBreak: sawBreak,
            hasContinue: sawContinue,
            mayThrow: sawMayThrow
        }
    }
}
