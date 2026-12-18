// Copyright 2026 The MathWorks, Inc.

import PathResolver from '../providers/navigation/PathResolver'
import { FieldCallSelection } from './FieldCallSelection'
import {
    AssignLhsTarget,
    classifyBoundPersistentVars,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    parseStaticRowStringArrayLiterals,
    ScopeFieldIR,
    someFieldExprChild
} from './FieldPathExtractor'

export type FieldCallTarget = ScopeFieldIR | 'external' | 'ambiguous' | 'unavailable'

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
        analysis.selectedScopes = new FieldCallSelection(analysis).selectScopes(scopes)
        analysis.computeAlwaysThrows(analysis.selectedScopes)
        analysis.selectedScopes = analysis.classifyPersistentScopes(analysis.selectedScopes)
        analysis.selectedScopes = analysis.retainIndirectWorkspaceMutations(analysis.selectedScopes)
        return analysis
    }

    get boundScopes (): ReadonlyMap<string, ScopeFieldIR> {
        return this.selectedScopes
    }

    private retainIndirectWorkspaceMutations (scopes: ReadonlyMap<string, ScopeFieldIR>): ReadonlyMap<string, ScopeFieldIR> {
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

        const rebound = new Map<string, ScopeFieldIR>()
        for (const scope of scopes.values()) {
            const hasCallerWorkspaceMutation = callerMutationScopes.has(scope.scopeKey)
            const hasBaseWorkspaceMutation = baseMutationScopes.has(scope.scopeKey)
            rebound.set(
                scope.scopeKey,
                hasCallerWorkspaceMutation === scope.hasCallerWorkspaceMutation && hasBaseWorkspaceMutation === scope.hasBaseWorkspaceMutation
                    ? scope
                    : { ...scope, hasCallerWorkspaceMutation, hasBaseWorkspaceMutation }
            )
        }
        return rebound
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
        const target = this.resolvedCalls.get(FieldCallAnalysis.key(callerScope, calleeName))
        if (target == null || target === 'external' || target === 'ambiguous' || target === 'unavailable') {
            return target
        }
        return this.selectedScopes.get(target.scopeKey) ?? target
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

    private isMandatoryAlwaysThrowExpr (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (this.isDirectAlwaysThrowExpr(sc, expr)) {
            return true
        }
        return someFieldExprChild(
            expr,
            (child, evaluation) => evaluation === 'eager' && this.isMandatoryAlwaysThrowExpr(sc, child)
        )
    }

    private isMandatoryAlwaysThrowTarget (sc: ScopeFieldIR, target: AssignLhsTarget): boolean {
        const isThrow = (expr: FieldExpr): boolean => this.isMandatoryAlwaysThrowExpr(sc, expr)
        if (target.kind === 'dynamic_field') {
            return (target.trailingExprs ?? []).some(isThrow) || isThrow(target.keyExpr)
        }
        return target.kind === 'indexed' && target.indexExprs.some(isThrow)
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
                for (const operand of expr.operands) {
                    this.collectCallsInExpr(operand.keyExpr, localVars, out)
                    if (operand.valueExpr != null) {
                        this.collectCallsInExpr(operand.valueExpr, localVars, out)
                    }
                }
                break
            case 'struct_conversion':
                this.collectCallsInExpr(expr.valueExpr, localVars, out)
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
            const controlExpr = stmt.kind === 'loop' ? stmt.iterOrCondExpr : undefined
            if (controlExpr != null && this.isMandatoryAlwaysThrowExpr(sc, controlExpr)) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if (stmt.kind === 'expr' && this.isMandatoryAlwaysThrowExpr(sc, stmt.expr)) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if (stmt.kind === 'assign' && (
                this.isMandatoryAlwaysThrowTarget(sc, stmt.lhs) || this.isMandatoryAlwaysThrowExpr(sc, stmt.rhs)
            )) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if (stmt.kind === 'multi_assign' && (
                stmt.targets.some(target => this.isMandatoryAlwaysThrowTarget(sc, target)) ||
                this.isMandatoryAlwaysThrowExpr(sc, stmt.rhs)
            )) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            }
            if (stmt.kind === 'struct_merge' && this.isMandatoryAlwaysThrowExpr(sc, stmt.srcExpr)) {
                return {
                    alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                    mayReturn: sawMayReturn,
                    mayBreakOrContinue: sawMayBreakOrContinue
                }
            } else if (stmt.kind === 'branch') {
                if (stmt.switchExpr != null && this.isMandatoryAlwaysThrowExpr(sc, stmt.switchExpr)) {
                    return {
                        alwaysThrows: !sawMayReturn && !sawMayBreakOrContinue,
                        mayReturn: sawMayReturn,
                        mayBreakOrContinue: sawMayBreakOrContinue
                    }
                }
                const bOutcomes: BlockThrowOutcome[] = []
                let conditionThrows = false
                for (const branch of stmt.branches) {
                    if (branch.condExpr != null && this.isMandatoryAlwaysThrowExpr(sc, branch.condExpr)) {
                        conditionThrows = true
                        break
                    }
                    bOutcomes.push(this.analyzeBlockThrowOutcome(sc, branch.body))
                }
                const branchAlwaysThrows =
                    (stmt.hasElseOrOtherwise || conditionThrows) &&
                    (conditionThrows || bOutcomes.length > 0) &&
                    bOutcomes.every(o => o.alwaysThrows)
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
