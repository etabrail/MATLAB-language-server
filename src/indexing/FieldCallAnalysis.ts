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
    LogicalOutcome,
    someAssignmentTargetExpr,
    someFieldExprChild,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'
import { analyzeForLoopIteration } from './FieldLoopExecution'

export type FieldCallTarget = ScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'
export type BoundFieldCallTarget = BoundScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'

export interface FieldCallAnalysisDependencies {
    readonly pathResolver: Pick<PathResolver, 'resolvePathDetailed'>
    readonly isUriInWorkspace: (uri: string) => boolean
}

interface BlockThrowOutcome {
    readonly alwaysThrows: boolean
    readonly canFallThrough: boolean
    readonly mayReturn: boolean
    readonly mayBreakOrContinue: boolean
}

/** Resolved calls and definite-throw facts owned by one field-analysis attempt. */
export class FieldCallAnalysis {
    private selectedScopes: ReadonlyMap<string, ScopeFieldIR> = new Map()
    private boundScopesByKey: ReadonlyMap<string, BoundScopeFieldIR> = new Map()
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

    get (callerScope: ScopeFieldIR, calleeName: string): FieldCallTarget | undefined {
        const target = this.resolvedCalls.get(FieldCallAnalysis.key(callerScope, calleeName))
        if (target == null || target === 'external' || target === 'ambiguous' || target === 'unavailable') {
            return target
        }
        return this.selectedScopes.get(target.scopeKey)
    }

    getBound (callerScope: ScopeFieldIR, calleeName: string): BoundFieldCallTarget | undefined {
        const target = this.resolvedCalls.get(FieldCallAnalysis.key(callerScope, calleeName))
        if (target == null || target === 'external' || target === 'ambiguous' || target === 'unavailable') {
            return target
        }
        return this.boundScopesByKey.get(target.scopeKey)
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
        const alwaysThrowOutcome = (): BlockThrowOutcome => ({
            alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
            canFallThrough: false,
            mayReturn: sawMayReturn,
            mayBreakOrContinue: sawMayBreakOrContinue
        })
        for (const stmt of stmts) {
            if (stmt.kind === 'return') {
                return { alwaysThrows: false, canFallThrough: false, mayReturn: true, mayBreakOrContinue: sawMayBreakOrContinue }
            }
            if (stmt.kind === 'break' || stmt.kind === 'continue') {
                return { alwaysThrows: false, canFallThrough: false, mayReturn: sawMayReturn, mayBreakOrContinue: true }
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
                if (stmt.switchExpr != null && this.isMandatoryAlwaysThrowExpr(sc, stmt.switchExpr)) {
                    return alwaysThrowOutcome()
                }
                const branch = analyzeOrderedBranches(
                    stmt,
                    () => undefined,
                    condition => this.analyzeExprOutcome(sc, condition),
                    body => this.analyzeBlockThrowOutcome(sc, body),
                    outcome => ({
                        canFallThrough: outcome.canFallThrough,
                        allPathsThrow: outcome.alwaysThrows,
                        hasNormalReturn: outcome.mayReturn,
                        hasBreakOrContinue: outcome.mayBreakOrContinue
                    })
                )
                const branchAlwaysThrows = branch.exit.allPathsThrow
                const branchMayReturn = branch.exit.hasNormalReturn
                const branchMayBreakOrContinue = branch.exit.hasBreakOrContinue
                if (branchAlwaysThrows) {
                    return alwaysThrowOutcome()
                }
                if (branchMayReturn) {
                    sawMayReturn = true
                }
                if (branchMayBreakOrContinue) {
                    sawMayBreakOrContinue = true
                }
                if (!branch.exit.canFallThrough) {
                    return {
                        alwaysThrows: false,
                        canFallThrough: false,
                        mayReturn: sawMayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue
                    }
                }
            } else if (stmt.kind === 'loop') {
                const headerOutcome = stmt.iterOrCondExpr != null
                    ? this.analyzeExprOutcome(sc, stmt.iterOrCondExpr)
                    : UNKNOWN_LOGICAL_OUTCOME
                if (alwaysThrowsOutcome(headerOutcome)) {
                    return alwaysThrowOutcome()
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
                if (
                    certainEntry &&
                    bodyOutcome.alwaysThrows &&
                    !bodyOutcome.mayReturn &&
                    !bodyOutcome.mayBreakOrContinue
                ) {
                    return alwaysThrowOutcome()
                }
                if (bodyOutcome.mayReturn) {
                    sawMayReturn = true
                }
                if (
                    certainEntry &&
                    !bodyOutcome.canFallThrough &&
                    !bodyOutcome.mayBreakOrContinue
                ) {
                    return {
                        alwaysThrows: false,
                        canFallThrough: false,
                        mayReturn: sawMayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue
                    }
                }
            } else if (stmt.kind === 'try_catch') {
                const tryOutcome = this.analyzeBlockThrowOutcome(sc, stmt.tryBody)
                const catchOutcome = stmt.catchBody != null ? this.analyzeBlockThrowOutcome(sc, stmt.catchBody) : null
                if (tryOutcome.alwaysThrows && catchOutcome?.alwaysThrows === true) {
                    return alwaysThrowOutcome()
                }
                if (tryOutcome.mayReturn || catchOutcome?.mayReturn === true) {
                    sawMayReturn = true
                }
                if (tryOutcome.mayBreakOrContinue || catchOutcome?.mayBreakOrContinue === true) {
                    sawMayBreakOrContinue = true
                }
            }
        }
        return { alwaysThrows: false, canFallThrough: true, mayReturn: sawMayReturn, mayBreakOrContinue: sawMayBreakOrContinue }
    }
}
