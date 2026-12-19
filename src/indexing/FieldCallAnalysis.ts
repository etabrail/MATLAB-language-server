// Copyright 2026 The MathWorks, Inc.

import PathResolver from '../providers/navigation/PathResolver'
import { FieldCallSelection } from './FieldCallSelection'
import {
    AssignLhsTarget,
    BoundScopeFieldIR,
    classifyBoundPersistentVars,
    collectWrittenVarsInStmts,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    isValidMatlabFieldName,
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
import { SCOPE_TAINT_BUILTINS } from './StaticReceiverTypeResolver'

export type FieldCallTarget = ScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'
export type BoundFieldCallTarget = BoundScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'
export type EvalWorkspaceTarget = 'self' | 'caller_or_dynamic' | 'base'
type BoundCallEffect = 'guaranteed_throw' | 'possible_throw' | 'normal_return'

const WORKSPACE_MUTATING_BUILTINS = new Set([...SCOPE_TAINT_BUILTINS, 'load', 'clear'])

/** Classifies dynamic evaluation builtins by the workspace they can mutate. */
export function classifyEvalWorkspaceCall (calleeName: string, args: readonly FieldExpr[]): EvalWorkspaceTarget | null {
    const lowerName = calleeName.toLowerCase()
    if (!SCOPE_TAINT_BUILTINS.has(lowerName)) {
        return null
    }
    if (lowerName !== 'evalin' && lowerName !== 'assignin') {
        return 'self'
    }
    const firstArg = args[0]
    return firstArg?.kind === 'literal' &&
        firstArg.scalarType === 'string' &&
        firstArg.stringValue?.toLowerCase() === 'base'
        ? 'base'
        : 'caller_or_dynamic'
}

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
    private readonly callerMutationScopes = new Set<string>()
    private readonly indirectCallerMutationScopes = new Set<string>()
    private readonly indirectBaseMutationScopes = new Set<string>()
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
        analysis.selectedScopes = new FieldCallSelection(analysis).selectScopes(scopes)
        analysis.computeWorkspaceMutationScopes(analysis.selectedScopes)
        analysis.computeAlwaysThrows(analysis.selectedScopes)
        analysis.boundScopesByKey = analysis.bindScopes(analysis.selectedScopes)
        return analysis
    }

    get boundScopes (): ReadonlyMap<string, BoundScopeFieldIR> {
        return this.boundScopesByKey
    }

    private isUnshadowedBuiltin (sc: ScopeFieldIR, calleeName: string): boolean {
        const lowerName = calleeName.toLowerCase()
        return !this.isBuiltinShadowedInWorkspace(sc, calleeName) &&
            !this.isBuiltinShadowedInWorkspace(sc, lowerName)
    }

    private isUnshadowedThrowBuiltin (sc: ScopeFieldIR, calleeName: string): boolean {
        return (calleeName === 'error' || calleeName === 'rethrow' || calleeName === 'assert') &&
            !this.isBuiltinShadowedInWorkspace(sc, calleeName)
    }

    private computeWorkspaceMutationScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): void {
        for (const fileIR of this.fileIRs.values()) {
            for (const event of fileIR.dynamicDispatch.evalCalls) {
                if (event.kind !== 'evalin' && event.kind !== 'assignin') {
                    continue
                }
                if (!event.isDirect) {
                    const targetScopes = event.targetsCallerOrDynamicWorkspace
                        ? this.indirectCallerMutationScopes
                        : this.indirectBaseMutationScopes
                    targetScopes.add(event.scopeKey)
                }
                if (!event.targetsCallerOrDynamicWorkspace) {
                    continue
                }
                const eventScope = scopes.get(event.scopeKey)
                if (event.isDirect && eventScope != null && this.isBuiltinShadowedInWorkspace(eventScope, event.kind)) {
                    continue
                }
                this.callerMutationScopes.add(event.scopeKey)
            }
        }
        for (const sc of scopes.values()) {
            if (!this.callerMutationScopes.has(sc.scopeKey) && this.stmtsMatchExpr(sc.statements, expr => this.exprIsCallerEval(sc, expr))) {
                this.callerMutationScopes.add(sc.scopeKey)
            }
        }
    }

    private exprIsCallerEval (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (
            expr.kind === 'call' &&
            classifyEvalWorkspaceCall(expr.calleeName, expr.args) === 'caller_or_dynamic' &&
            this.isUnshadowedBuiltin(sc, expr.calleeName)
        ) {
            return true
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprIsCallerEval(sc, child)
        )
    }

    private stmtsMatchExpr (
        stmts: readonly FieldStmt[],
        predicate: (expr: FieldExpr) => boolean,
        stmtPredicate?: (stmt: FieldStmt) => boolean
    ): boolean {
        for (const stmt of stmts) {
            if (stmtPredicate?.(stmt) === true) {
                return true
            }
            if (stmt.kind === 'expr' && predicate(stmt.expr)) {
                return true
            }
            if (stmt.kind === 'assign' && (
                someAssignmentTargetExpr(stmt.lhs, predicate) ||
                predicate(stmt.rhs)
            )) {
                return true
            }
            if (stmt.kind === 'multi_assign' && (
                stmt.targets.some(t => someAssignmentTargetExpr(t, predicate)) ||
                predicate(stmt.rhs)
            )) {
                return true
            }
            if (stmt.kind === 'branch' && (
                (stmt.switchExpr != null && predicate(stmt.switchExpr)) ||
                stmt.branches.some(b =>
                    (b.condExpr != null && predicate(b.condExpr)) ||
                    this.stmtsMatchExpr(b.body, predicate, stmtPredicate)
                )
            )) {
                return true
            }
            if (stmt.kind === 'loop' && (
                (stmt.iterOrCondExpr != null && predicate(stmt.iterOrCondExpr)) ||
                this.stmtsMatchExpr(stmt.body, predicate, stmtPredicate)
            )) {
                return true
            }
            if (stmt.kind === 'try_catch' && (
                this.stmtsMatchExpr(stmt.tryBody, predicate, stmtPredicate) ||
                this.stmtsMatchExpr(stmt.catchBody, predicate, stmtPredicate)
            )) {
                return true
            }
            if (stmt.kind === 'struct_merge' && (
                predicate(stmt.srcExpr) ||
                this.stmtsMatchExpr(stmt.fallbackStmts, predicate, stmtPredicate)
            )) {
                return true
            }
        }
        return false
    }

    private calleeMutatesCallerWorkspace (sc: ScopeFieldIR, calleeName: string): boolean {
        const resolved = this.get(sc, calleeName)
        return resolved != null &&
            resolved !== 'external' &&
            resolved !== 'ambiguous' &&
            resolved !== 'unavailable' &&
            this.callerMutationScopes.has(resolved.scopeKey)
    }

    private bindScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, BoundScopeFieldIR> {
        const bound = new Map<string, BoundScopeFieldIR>()
        for (const scope of scopes.values()) {
            const persistentClassifications = scope.persistentVars.size === 0
                ? new Map()
                : classifyBoundPersistentVars(scope, {
                    isAlwaysThrowExpr: expr => this.isThrowExpr(scope, expr, true),
                    isEmptyGuard: expr => expr.kind === 'call' && expr.calleeName === 'isempty' && !this.isBuiltinShadowedInWorkspace(scope, 'isempty')
                })
            bound.set(scope.scopeKey, {
                ...scope,
                persistentClassifications,
                hasCallerWorkspaceMutation: this.indirectCallerMutationScopes.has(scope.scopeKey),
                hasBaseWorkspaceMutation: this.indirectBaseMutationScopes.has(scope.scopeKey)
            })
        }
        return bound
    }

    classifyBoundCallEffect (
        scope: ScopeFieldIR,
        expr: Extract<FieldExpr, { kind: 'call' }>
    ): BoundCallEffect {
        const calleeName = expr.calleeName
        if (this.isUnshadowedThrowBuiltin(scope, calleeName)) {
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

    private isThrowExpr (sc: ScopeFieldIR, expr: FieldExpr, includePossibleAssert: boolean): boolean {
        if (expr.kind === 'call') {
            const effect = this.classifyBoundCallEffect(sc, expr)
            if (effect === 'guaranteed_throw') {
                return true
            }
            return includePossibleAssert &&
                effect === 'possible_throw' &&
                this.isUnshadowedThrowBuiltin(sc, expr.calleeName)
        }
        return this.isUnboundVariableExpr(sc, expr) &&
            this.isResolvedAlwaysThrow(this.get(sc, expr.name))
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
        return this.isThrowExpr(sc, expr, false)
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
                const initialAssigned = new Set<string>()
                for (const param of sc.inputParams) {
                    if (param != null) {
                        initialAssigned.add(param)
                    }
                }
                if (sc.isConstructor && sc.outputParams.length > 0 && sc.outputParams[0] != null) {
                    initialAssigned.add(sc.outputParams[0])
                }
                for (const gName of sc.globalVars) {
                    initialAssigned.add(gName)
                }
                for (const pName of sc.persistentVars) {
                    initialAssigned.add(pName)
                }
                allPathsThrow = this.analyzeBlockThrowState(sc, sc.statements, new Set(), initialAssigned).exit.allPathsThrow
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

    /** Reports whether evaluating this expression itself (excluding children and `var` lookup) may throw. */
    mayThrowExprSelf (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'literal' || expr.kind === 'anonymous_func' || expr.kind === 'short_circuit' || expr.kind === 'var') {
            return false
        }
        if (expr.kind === 'call') {
            return this.classifyBoundCallEffect(sc, expr) === 'possible_throw'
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
        return true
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

    private expressionMayThrow (sc: ScopeFieldIR, expr: FieldExpr, assigned: ReadonlySet<string>): boolean {
        if (expr.kind === 'literal' || expr.kind === 'anonymous_func') {
            return false
        }
        if (expr.kind === 'call') {
            return this.classifyBoundCallEffect(sc, expr) === 'normal_return'
                ? expr.args.some(arg => this.expressionMayThrow(sc, arg, assigned))
                : true
        }
        if (expr.kind === 'var') {
            const varName = expr.name
            if (this.isUnboundVariableExpr(sc, expr)) {
                return true
            }
            return !sc.globalVars.has(varName) &&
                !sc.persistentVars.has(varName) &&
                !assigned.has(varName)
        }
        if (expr.kind === 'short_circuit') {
            if (expr.evaluationContext === 'value' && expr.operator !== '&&' && expr.operator !== '||') {
                return expr.operands.some(operand => this.expressionMayThrow(sc, operand, assigned))
            }
            const isAnd = expr.operator === '&&' || expr.operator === '&'
            let mayThrow = false
            for (const operand of expr.operands) {
                const outcome = this.analyzeExprOutcome(sc, operand)
                mayThrow ||= this.expressionMayThrow(sc, operand, assigned)
                if (alwaysThrowsOutcome(outcome) || (isAnd ? !outcome.canBeTrue : !outcome.canBeFalse)) {
                    break
                }
            }
            return mayThrow
        }
        return this.mayThrowExprSelf(sc, expr)
    }

    private simpleStatementMayThrow (sc: ScopeFieldIR, stmt: FieldStmt, assigned: ReadonlySet<string>): boolean {
        switch (stmt.kind) {
            case 'expr':
                return this.expressionMayThrow(sc, stmt.expr, assigned)
            case 'assign':
                return (stmt.lhs.kind !== 'var' && stmt.lhs.kind !== 'discard') || this.expressionMayThrow(sc, stmt.rhs, assigned)
            case 'multi_assign':
                return stmt.targets.some(target => target.kind !== 'var' && target.kind !== 'discard') || this.expressionMayThrow(sc, stmt.rhs, assigned)
            case 'struct_merge':
            case 'clear':
            case 'bare_load':
                return true
            default:
                return false
        }
    }

    private canTrackScalarStructLocal (sc: ScopeFieldIR, varName: string): boolean {
        return !sc.nestedMutatedVars.has(varName) && !sc.globalVars.has(varName) && !sc.persistentVars.has(varName)
    }

    private isScalarStructExpr (expr: FieldExpr, scalarLocals: ReadonlySet<string>): boolean {
        if (expr.kind === 'struct_literal') {
            return expr.shape === 'scalar' && expr.operands.every(operand =>
                operand.knownKey != null && isValidMatlabFieldName(operand.knownKey.key)
            )
        }
        return expr.kind === 'var' && scalarLocals.has(expr.name)
    }

    private exprMayMutateWorkspace (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            if (WORKSPACE_MUTATING_BUILTINS.has(expr.calleeName.toLowerCase()) && this.isUnshadowedBuiltin(sc, expr.calleeName)) {
                return true
            }
            if (this.calleeMutatesCallerWorkspace(sc, expr.calleeName)) {
                return true
            }
        } else if (this.isUnboundVariableExpr(sc, expr) && this.calleeMutatesCallerWorkspace(sc, expr.name)) {
            return true
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprMayMutateWorkspace(sc, child)
        )
    }

    private stmtsMayMutateWorkspace (sc: ScopeFieldIR, stmts: readonly FieldStmt[]): boolean {
        return this.stmtsMatchExpr(
            stmts,
            expr => this.exprMayMutateWorkspace(sc, expr),
            stmt => stmt.kind === 'bare_load' || (stmt.kind === 'clear' && stmt.targets === 'all')
        )
    }

    private intersectSets (sets: ReadonlyArray<ReadonlySet<string>>): Set<string> {
        if (sets.length === 0) {
            return new Set()
        }
        const out = new Set<string>(sets[0])
        for (let i = 1; i < sets.length; i++) {
            for (const name of out) {
                if (!sets[i].has(name)) {
                    out.delete(name)
                }
            }
        }
        return out
    }

    private targetRootVar (target: AssignLhsTarget): string | null {
        if (target.kind === 'var') {
            return target.name
        }
        if (target.kind === 'dotted' || target.kind === 'dynamic_field' || target.kind === 'indexed') {
            return target.rootName
        }
        return null
    }

    private collectClearedVarsInStmts (stmts: readonly FieldStmt[], out: Set<string>): void {
        this.stmtsMatchExpr(stmts, () => false, stmt => {
            if (stmt.kind === 'clear' && stmt.targets !== 'all') {
                for (const name of stmt.targets) {
                    out.add(name)
                }
            }
            return false
        })
    }

    private analyzeBlockThrowState (
        sc: ScopeFieldIR,
        stmts: readonly FieldStmt[],
        incomingScalarLocals: ReadonlySet<string>,
        incomingAssigned: ReadonlySet<string>
    ): { readonly exit: FieldBlockExitFacts, readonly scalarLocals: Set<string>, readonly assigned: Set<string> } {
        let sawNormalReturn = false
        let sawBreak = false
        let sawContinue = false
        let sawMayThrow = false
        let scalarLocals = new Set<string>(incomingScalarLocals)
        let assigned = new Set<string>(incomingAssigned)
        const terminalOutcome = (allPathsThrow: boolean): { readonly exit: FieldBlockExitFacts, readonly scalarLocals: Set<string>, readonly assigned: Set<string> } => ({
            exit: {
                allPathsThrow,
                canFallThrough: false,
                hasNormalReturn: sawNormalReturn,
                hasBreak: sawBreak,
                hasContinue: sawContinue,
                mayThrow: sawMayThrow
            },
            scalarLocals,
            assigned
        })
        const alwaysThrowOutcome = (): { readonly exit: FieldBlockExitFacts, readonly scalarLocals: Set<string>, readonly assigned: Set<string> } => {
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
                    sawMayThrow ||= this.expressionMayThrow(sc, stmt.switchExpr, assigned)
                    if (this.exprMayMutateWorkspace(sc, stmt.switchExpr)) {
                        scalarLocals.clear()
                        assigned.clear()
                    }
                }
                const selector = staticFieldValue(stmt.switchExpr)
                const continuingScalarLocals: Array<Set<string>> = []
                const continuingAssigned: Array<Set<string>> = []
                let testScalarLocals = new Set<string>(scalarLocals)
                let testAssigned = new Set<string>(assigned)
                const branch = analyzeOrderedBranches(
                    stmt,
                    () => ({
                        scalarLocals: new Set<string>(testScalarLocals),
                        assigned: new Set<string>(testAssigned)
                    }),
                    (condition, branchFacts) => {
                        const outcome = this.analyzeExprOutcome(sc, condition)
                        const condMayThrow = this.expressionMayThrow(sc, condition, branchFacts.assigned)
                        if (this.exprMayMutateWorkspace(sc, condition)) {
                            branchFacts.scalarLocals.clear()
                            branchFacts.assigned.clear()
                        }
                        testScalarLocals = new Set<string>(branchFacts.scalarLocals)
                        testAssigned = new Set<string>(branchFacts.assigned)
                        return { ...outcome, canThrow: outcome.canThrow || condMayThrow }
                    },
                    (body, branchFacts) => {
                        const state = this.analyzeBlockThrowState(sc, body, branchFacts.scalarLocals, branchFacts.assigned)
                        if (state.exit.canFallThrough) {
                            continuingScalarLocals.push(state.scalarLocals)
                            continuingAssigned.push(state.assigned)
                        }
                        return state
                    },
                    state => state.exit,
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
                if (branch.fellThroughWithoutBody) {
                    continuingScalarLocals.push(testScalarLocals)
                    continuingAssigned.push(testAssigned)
                }
                scalarLocals = this.intersectSets(continuingScalarLocals)
                assigned = this.intersectSets(continuingAssigned)
            } else if (stmt.kind === 'loop') {
                const headerOutcome = stmt.iterOrCondExpr != null
                    ? this.analyzeExprOutcome(sc, stmt.iterOrCondExpr)
                    : UNKNOWN_LOGICAL_OUTCOME
                if (alwaysThrowsOutcome(headerOutcome)) {
                    return alwaysThrowOutcome()
                }
                if (stmt.iterOrCondExpr != null) {
                    sawMayThrow ||= this.expressionMayThrow(sc, stmt.iterOrCondExpr, assigned)
                    if (this.exprMayMutateWorkspace(sc, stmt.iterOrCondExpr)) {
                        scalarLocals.clear()
                        assigned.clear()
                    }
                }
                if (stmt.loopKind === 'while' && !headerOutcome.canBeTrue) {
                    continue
                }
                const headerIsScalarStruct = stmt.iterOrCondExpr != null && this.isScalarStructExpr(stmt.iterOrCondExpr, scalarLocals)
                const iterationCount = stmt.loopKind === 'for'
                    ? analyzeForLoopIteration(stmt, undefined, expr => this.isScalarStructExpr(expr, scalarLocals)).count
                    : null
                if (iterationCount?.kind === 'exact' && iterationCount.value === 0) {
                    if (stmt.loopKind === 'for' && stmt.isParfor !== true && stmt.loopVar != null) {
                        scalarLocals.delete(stmt.loopVar)
                        assigned.add(stmt.loopVar)
                    }
                    continue
                }
                const certainEntry = stmt.loopKind === 'while'
                    ? !headerOutcome.canBeFalse
                    : iterationCount?.kind === 'exact' && iterationCount.value > 0
                const bodyMutatesWorkspace = this.stmtsMayMutateWorkspace(sc, stmt.body)
                const bodyWrittenVars = new Set<string>()
                collectWrittenVarsInStmts(stmt.body, bodyWrittenVars)
                const bodyClearedVars = new Set<string>()
                this.collectClearedVarsInStmts(stmt.body, bodyClearedVars)
                const bodyScalarLocals = new Set<string>(scalarLocals)
                const bodyAssigned = new Set<string>(assigned)
                if (bodyMutatesWorkspace) {
                    bodyScalarLocals.clear()
                    bodyAssigned.clear()
                } else {
                    if (!(stmt.loopKind === 'for' && stmt.isParfor !== true && iterationCount?.kind === 'exact' && iterationCount.value === 1)) {
                        for (const written of bodyWrittenVars) {
                            bodyScalarLocals.delete(written)
                        }
                    }
                    for (const cleared of bodyClearedVars) {
                        bodyAssigned.delete(cleared)
                    }
                }
                if (stmt.loopVar != null) {
                    if (stmt.loopKind === 'for' && stmt.isParfor !== true && headerIsScalarStruct && this.canTrackScalarStructLocal(sc, stmt.loopVar) && !bodyMutatesWorkspace) {
                        bodyScalarLocals.add(stmt.loopVar)
                    } else {
                        bodyScalarLocals.delete(stmt.loopVar)
                    }
                    if (stmt.loopKind === 'for') {
                        bodyAssigned.add(stmt.loopVar)
                    }
                }
                const bodyState = this.analyzeBlockThrowState(sc, stmt.body, bodyScalarLocals, bodyAssigned)
                const bodyOutcome = bodyState.exit
                sawMayThrow ||= bodyOutcome.mayThrow
                sawNormalReturn ||= bodyOutcome.hasNormalReturn
                if (certainEntry && bodyOutcome.allPathsThrow && !bodyOutcome.hasNormalReturn && !bodyOutcome.hasBreak && !bodyOutcome.hasContinue) {
                    return alwaysThrowOutcome()
                }
                if (certainEntry && !bodyOutcome.canFallThrough && !bodyOutcome.hasBreak && !bodyOutcome.hasContinue) {
                    return terminalOutcome(false)
                }
                if (bodyMutatesWorkspace) {
                    scalarLocals.clear()
                    assigned.clear()
                } else {
                    for (const written of bodyWrittenVars) {
                        scalarLocals.delete(written)
                    }
                    for (const cleared of bodyClearedVars) {
                        assigned.delete(cleared)
                    }
                    if (stmt.loopVar != null) {
                        scalarLocals.delete(stmt.loopVar)
                        if (stmt.loopKind === 'for' && stmt.isParfor !== true && !bodyClearedVars.has(stmt.loopVar)) {
                            assigned.add(stmt.loopVar)
                        }
                    }
                }
            } else if (stmt.kind === 'try_catch') {
                const tryState = this.analyzeBlockThrowState(sc, stmt.tryBody, scalarLocals, assigned)
                const tryOutcome = tryState.exit
                sawNormalReturn ||= tryOutcome.hasNormalReturn
                sawBreak ||= tryOutcome.hasBreak
                sawContinue ||= tryOutcome.hasContinue
                let canFallThrough = tryOutcome.canFallThrough
                const continuingScalarLocals: Array<Set<string>> = []
                const continuingAssigned: Array<Set<string>> = []
                if (tryOutcome.canFallThrough) {
                    continuingScalarLocals.push(tryState.scalarLocals)
                    continuingAssigned.push(tryState.assigned)
                }
                if (tryOutcome.mayThrow) {
                    const catchEntryLocals = new Set<string>(scalarLocals)
                    const catchEntryAssigned = new Set<string>(assigned)
                    if (this.stmtsMayMutateWorkspace(sc, stmt.tryBody)) {
                        catchEntryLocals.clear()
                        catchEntryAssigned.clear()
                    } else {
                        const tryWrittenVars = new Set<string>()
                        collectWrittenVarsInStmts(stmt.tryBody, tryWrittenVars)
                        for (const written of tryWrittenVars) {
                            catchEntryLocals.delete(written)
                        }
                        const tryClearedVars = new Set<string>()
                        this.collectClearedVarsInStmts(stmt.tryBody, tryClearedVars)
                        for (const cleared of tryClearedVars) {
                            catchEntryAssigned.delete(cleared)
                        }
                    }
                    if (stmt.catchVar != null) {
                        catchEntryLocals.delete(stmt.catchVar)
                        catchEntryAssigned.add(stmt.catchVar)
                    }
                    const catchState = this.analyzeBlockThrowState(sc, stmt.catchBody, catchEntryLocals, catchEntryAssigned)
                    const catchOutcome = catchState.exit
                    sawNormalReturn ||= catchOutcome.hasNormalReturn
                    sawBreak ||= catchOutcome.hasBreak
                    sawContinue ||= catchOutcome.hasContinue
                    sawMayThrow ||= catchOutcome.mayThrow
                    canFallThrough ||= catchOutcome.canFallThrough
                    if (catchOutcome.canFallThrough) {
                        continuingScalarLocals.push(catchState.scalarLocals)
                        continuingAssigned.push(catchState.assigned)
                    }
                    if (!canFallThrough && tryOutcome.allPathsThrow && catchOutcome.allPathsThrow) {
                        return alwaysThrowOutcome()
                    }
                }
                if (!canFallThrough) {
                    return terminalOutcome(false)
                }
                scalarLocals = this.intersectSets(continuingScalarLocals)
                assigned = this.intersectSets(continuingAssigned)
            } else {
                sawMayThrow ||= this.simpleStatementMayThrow(sc, stmt, assigned)
                if (stmt.kind === 'clear') {
                    if (stmt.targets === 'all') {
                        scalarLocals.clear()
                        assigned.clear()
                    } else {
                        for (const name of stmt.targets) {
                            scalarLocals.delete(name)
                            assigned.delete(name)
                        }
                    }
                } else if (stmt.kind === 'bare_load') {
                    scalarLocals.clear()
                    assigned.clear()
                } else if (stmt.kind === 'expr') {
                    if (this.exprMayMutateWorkspace(sc, stmt.expr)) {
                        scalarLocals.clear()
                        assigned.clear()
                    }
                } else if (stmt.kind === 'assign') {
                    if (
                        someAssignmentTargetExpr(stmt.lhs, e => this.exprMayMutateWorkspace(sc, e)) ||
                        this.exprMayMutateWorkspace(sc, stmt.rhs)
                    ) {
                        scalarLocals.clear()
                        assigned.clear()
                    } else if (stmt.lhs.kind === 'var') {
                        if (this.canTrackScalarStructLocal(sc, stmt.lhs.name) && this.isScalarStructExpr(stmt.rhs, scalarLocals)) {
                            scalarLocals.add(stmt.lhs.name)
                        } else {
                            scalarLocals.delete(stmt.lhs.name)
                        }
                        assigned.add(stmt.lhs.name)
                    } else {
                        const root = this.targetRootVar(stmt.lhs)
                        if (root != null) {
                            scalarLocals.delete(root)
                            assigned.add(root)
                        }
                    }
                } else if (stmt.kind === 'multi_assign') {
                    if (
                        stmt.targets.some(t => someAssignmentTargetExpr(t, e => this.exprMayMutateWorkspace(sc, e))) ||
                        this.exprMayMutateWorkspace(sc, stmt.rhs)
                    ) {
                        scalarLocals.clear()
                        assigned.clear()
                    } else {
                        for (const target of stmt.targets) {
                            const root = this.targetRootVar(target)
                            if (root != null) {
                                scalarLocals.delete(root)
                                assigned.add(root)
                            }
                        }
                    }
                } else if (stmt.kind === 'struct_merge') {
                    if (this.exprMayMutateWorkspace(sc, stmt.srcExpr)) {
                        scalarLocals.clear()
                        assigned.clear()
                    } else {
                        scalarLocals.delete(stmt.dstVar)
                        assigned.add(stmt.dstVar)
                    }
                }
            }
        }
        return {
            exit: {
                allPathsThrow: false,
                canFallThrough: true,
                hasNormalReturn: sawNormalReturn,
                hasBreak: sawBreak,
                hasContinue: sawContinue,
                mayThrow: sawMayThrow
            },
            scalarLocals,
            assigned
        }
    }
}
