// Copyright 2026 The MathWorks, Inc.

import { MatlabFunctionScopeInfo } from './FileInfoIndex'
import PathResolver from '../providers/navigation/PathResolver'
import { namedHandleAt } from './NamedHandle'
import { FieldCallSelection } from './FieldCallSelection'
import { CooperativeCancellation, raceWithCancellation } from './FieldCancellation'
import type {
    AssignLhsTarget,
    BoundScopeFieldIR,
    FieldCallTarget,
    FieldExpr,
    FieldStmt,
    FileFieldPathIR,
    ScopeFieldIR
} from './FieldIR'
import {
    classifyBoundPersistentVars,
    collectLhsRootVar,
    collectWrittenVarsInStmts,
    isTrackableLocalVar,
    isValidMatlabFieldName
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
    someFieldStmtChild,
    UNKNOWN_LOGICAL_OUTCOME
} from './FieldControlFlow'
import { analyzeForLoopIteration } from './FieldLoopExecution'
import { SCOPE_TAINT_BUILTINS } from './StaticReceiverTypeResolver'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export type BoundFieldCallTarget = FieldCallTarget<BoundScopeFieldIR>
export type EvalWorkspaceTarget = 'self' | 'caller_or_dynamic' | 'base'
type BoundCallEffect = 'guaranteed_throw' | 'possible_throw' | 'normal_return'

const WORKSPACE_MUTATING_BUILTINS = new Set([...SCOPE_TAINT_BUILTINS, 'load', 'clear', 'clearvars'])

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

/** Classifies indirect `feval`/`builtin` invocations that can dynamically mutate workspace state. */
export function classifyIndirectWorkspaceMutationCall (
    calleeName: string,
    args: readonly FieldExpr[]
): { readonly target: EvalWorkspaceTarget | 'self_clear_or_load' | 'dynamic', readonly targetName?: string } | null {
    const lowerName = calleeName.toLowerCase()
    if (lowerName !== 'feval' && lowerName !== 'builtin') {
        return null
    }
    const first = args[0]
    const rawTarget = first?.kind === 'literal' ? (first.stringValue ?? first.handleName) : undefined
    if (rawTarget == null) {
        return { target: 'dynamic' }
    }
    const targetLower = rawTarget.toLowerCase()
    const evalTarget = classifyEvalWorkspaceCall(targetLower, args.slice(1))
    if (evalTarget != null) {
        return { target: evalTarget, targetName: targetLower }
    }
    if (targetLower === 'load' || targetLower === 'clear' || targetLower === 'clearvars') {
        return { target: 'self_clear_or_load', targetName: targetLower }
    }
    return null
}

export interface FieldCallAnalysisDependencies {
    readonly pathResolver: Pick<PathResolver, 'resolvePath'> & Partial<Pick<PathResolver, 'resolvePathsBatch' | 'getMatlabRoot'>>
    readonly isUriInWorkspace: (uri: string) => boolean
}

interface BlockThrowState {
    readonly exit: FieldBlockExitFacts
    readonly scalarLocals: Set<string>
    readonly assigned: Set<string>
}

/** Resolved calls and definite-throw facts owned by one field-analysis attempt. */
export class FieldCallAnalysis {
    private selectedScopes: ReadonlyMap<string, ScopeFieldIR> = new Map()
    private boundScopesByKey: ReadonlyMap<string, BoundScopeFieldIR> = new Map()
    private readonly resolvedCalls = new Map<string, FieldCallTarget>()
    private readonly shadowedWorkspaceBuiltins = new Set<string>()
    private readonly selfWorkspaceMutationScopes = new Set<string>()
    private readonly callerMutationScopes = new Set<string>()
    private readonly baseMutationScopes = new Set<string>()
    private readonly alwaysThrowsScopes = new Set<string>()
    private readonly throwDependents = new Map<string, Set<string>>()
    private evaluatingThrowScope: string | null = null
    private _hadResolverErrors = false
    private matlabRootKey: string | null = null

    get hadResolverErrors (): boolean {
        return this._hadResolverErrors
    }

    private constructor (
        private readonly fileIRs: ReadonlyMap<string, FileFieldPathIR>,
        private readonly workspaceResolvableNamesLower: ReadonlySet<string>,
        private readonly deps: FieldCallAnalysisDependencies,
        private readonly cancel?: CooperativeCancellation
    ) {}

    static async create (
        fileIRs: ReadonlyMap<string, FileFieldPathIR>,
        scopes: ReadonlyMap<string, ScopeFieldIR>,
        workspaceResolvableNamesLower: ReadonlySet<string>,
        deps: FieldCallAnalysisDependencies,
        cancel?: CooperativeCancellation
    ): Promise<FieldCallAnalysis> {
        const analysis = new FieldCallAnalysis(fileIRs, workspaceResolvableNamesLower, deps, cancel)
        await analysis.resolveCalls(scopes)
        cancel?.checkSync()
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

    isCleanCapturedEvalc (sc: ScopeFieldIR, expr: Extract<FieldExpr, { kind: 'call' }>): boolean {
        if (expr.calleeName.toLowerCase() !== 'evalc' || expr.capturedCall == null || !this.isUnshadowedBuiltin(sc, 'evalc')) {
            return false
        }
        const capturedTarget = this.get(sc, expr.capturedCall.calleeName)
        return capturedTarget != null &&
            capturedTarget !== 'external' &&
            capturedTarget !== 'ambiguous' &&
            capturedTarget !== 'unavailable'
    }

    isResolvedIndexedRunCall (sc: ScopeFieldIR, expr: Extract<FieldExpr, { kind: 'call' }>): boolean {
        if (expr.calleeName.toLowerCase() !== 'run' || !this.isUnshadowedBuiltin(sc, 'run')) {
            return false
        }
        const fileIR = this.fileIRs.get(sc.fileKey)
        if (fileIR == null) {
            return false
        }
        const runCall = fileIR.dynamicDispatch.runCalls.find(rc =>
            rc.scopeKey === sc.scopeKey &&
            rc.range.start.line === expr.range.start.line &&
            rc.range.start.character === expr.range.start.character
        )
        if (runCall?.resolvedPath == null) {
            return false
        }
        return this.fileIRs.has(canonicalFileKey(toCanonicalFileUri(runCall.resolvedPath)))
    }

    private isWithinMatlabRoot (uri: string): boolean {
        if (this.matlabRootKey == null) {
            return false
        }
        const key = canonicalFileKey(uri)
        if (key === this.matlabRootKey) {
            return true
        }
        if (!key.startsWith(this.matlabRootKey)) {
            return false
        }
        const nextChar = key[this.matlabRootKey.length]
        return nextChar === '/' || nextChar === '\\'
    }

    private computeWorkspaceMutationScopes (scopes: ReadonlyMap<string, ScopeFieldIR>): void {
        for (const fileIR of this.fileIRs.values()) {
            for (const event of fileIR.dynamicDispatch.evalCalls) {
                const eventScope = scopes.get(event.scopeKey)
                if (event.isDirect && eventScope != null && this.isBuiltinShadowedInWorkspace(eventScope, event.kind)) {
                    continue
                }
                if (event.kind === 'evalin' || event.kind === 'assignin') {
                    if (event.targetsCallerOrDynamicWorkspace) {
                        this.callerMutationScopes.add(event.scopeKey)
                        this.selfWorkspaceMutationScopes.add(event.scopeKey)
                    } else {
                        this.baseMutationScopes.add(event.scopeKey)
                        if (eventScope != null && (eventScope.isScriptGlobal || eventScope.globalVars.size > 0)) {
                            this.selfWorkspaceMutationScopes.add(event.scopeKey)
                        }
                    }
                } else if (!event.isDirect) {
                    this.selfWorkspaceMutationScopes.add(event.scopeKey)
                }
            }
        }
        for (const sc of scopes.values()) {
            if (!this.callerMutationScopes.has(sc.scopeKey) && this.stmtsMatchExpr(sc.statements, expr => this.exprIsCallerEval(sc, expr))) {
                this.callerMutationScopes.add(sc.scopeKey)
                this.selfWorkspaceMutationScopes.add(sc.scopeKey)
            }
            if (!this.baseMutationScopes.has(sc.scopeKey) && this.stmtsMatchExpr(sc.statements, expr => this.exprIsBaseEval(sc, expr))) {
                this.baseMutationScopes.add(sc.scopeKey)
                if (sc.isScriptGlobal || sc.globalVars.size > 0) {
                    this.selfWorkspaceMutationScopes.add(sc.scopeKey)
                }
            }
            if (!this.selfWorkspaceMutationScopes.has(sc.scopeKey) && this.stmtsMayMutateOwnWorkspace(sc, sc.statements)) {
                this.selfWorkspaceMutationScopes.add(sc.scopeKey)
            }
        }
        // Any scope invoking a caller-mutating callee (or a base-mutating callee from a script/global scope)
        // can have its own local workspace mutated.
        for (const sc of scopes.values()) {
            if (this.selfWorkspaceMutationScopes.has(sc.scopeKey)) {
                continue
            }
            const callsWorkspaceMutator = this.stmtsMatchExpr(sc.statements, expr => this.exprCallsWorkspaceMutator(sc, expr))
            if (callsWorkspaceMutator) {
                this.selfWorkspaceMutationScopes.add(sc.scopeKey)
            }
        }
    }

    private exprIsCallerEval (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            if (
                classifyEvalWorkspaceCall(expr.calleeName, expr.args) === 'caller_or_dynamic' &&
                this.isUnshadowedBuiltin(sc, expr.calleeName)
            ) {
                return true
            }
            const indirect = this.isUnshadowedBuiltin(sc, expr.calleeName)
                ? classifyIndirectWorkspaceMutationCall(expr.calleeName, expr.args)
                : null
            if (indirect?.target === 'caller_or_dynamic') {
                return true
            }
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprIsCallerEval(sc, child)
        )
    }

    private exprIsBaseEval (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            if (
                classifyEvalWorkspaceCall(expr.calleeName, expr.args) === 'base' &&
                this.isUnshadowedBuiltin(sc, expr.calleeName)
            ) {
                return true
            }
            const indirect = this.isUnshadowedBuiltin(sc, expr.calleeName)
                ? classifyIndirectWorkspaceMutationCall(expr.calleeName, expr.args)
                : null
            if (indirect?.target === 'base') {
                return true
            }
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprIsBaseEval(sc, child)
        )
    }

    private exprMutatesOwnWorkspace (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'call') {
            if (this.isCleanCapturedEvalc(sc, expr)) {
                return expr.capturedCall != null && this.exprMutatesOwnWorkspace(sc, expr.capturedCall)
            }
            if (WORKSPACE_MUTATING_BUILTINS.has(expr.calleeName.toLowerCase()) && this.isUnshadowedBuiltin(sc, expr.calleeName)) {
                const evalTarget = classifyEvalWorkspaceCall(expr.calleeName, expr.args)
                if (evalTarget !== 'base' || sc.isScriptGlobal || sc.globalVars.size > 0) {
                    return true
                }
            }
            if (this.isUnshadowedBuiltin(sc, expr.calleeName)) {
                const indirect = classifyIndirectWorkspaceMutationCall(expr.calleeName, expr.args)
                if (indirect != null && (indirect.target !== 'base' || sc.isScriptGlobal || sc.globalVars.size > 0)) {
                    return true
                }
            }
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprMutatesOwnWorkspace(sc, child)
        )
    }

    stmtsMayMutateOwnWorkspace (sc: ScopeFieldIR, stmts: readonly FieldStmt[]): boolean {
        return this.stmtsMatchExpr(
            stmts,
            expr => this.exprMutatesOwnWorkspace(sc, expr),
            stmt => stmt.kind === 'bare_load' || (stmt.kind === 'clear' && stmt.targets === 'all')
        )
    }

    private exprCallsWorkspaceMutator (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        const checkTarget = (calleeName: string): boolean => {
            const resolved = this.get(sc, calleeName)
            if (resolved == null || resolved === 'external' || resolved === 'ambiguous' || resolved === 'unavailable') {
                return false
            }
            if (this.callerMutationScopes.has(resolved.scopeKey)) {
                return true
            }
            return (sc.isScriptGlobal || sc.globalVars.size > 0) && this.baseMutationScopes.has(resolved.scopeKey)
        }
        if (expr.kind === 'call') {
            if (checkTarget(expr.calleeName)) {
                return true
            }
            if (expr.capturedCall != null && this.exprCallsWorkspaceMutator(sc, expr.capturedCall)) {
                return true
            }
            if (expr.calleeName.toLowerCase() === 'feval' && this.isUnshadowedBuiltin(sc, expr.calleeName)) {
                const first = expr.args[0]
                const targetName = first?.kind === 'literal' ? (first.stringValue ?? first.handleName) : undefined
                if (targetName != null && checkTarget(targetName)) {
                    return true
                }
            }
        } else if (this.isUnboundVariableExpr(sc, expr) && checkTarget(expr.name)) {
            return true
        }
        return someFieldExprChild(expr, (child, evaluation) =>
            evaluation !== 'deferred' && this.exprCallsWorkspaceMutator(sc, child)
        )
    }

    private stmtsMatchExpr (
        stmts: readonly FieldStmt[],
        predicate: (expr: FieldExpr) => boolean,
        stmtPredicate?: (stmt: FieldStmt) => boolean
    ): boolean {
        return stmts.some(stmt =>
            stmtPredicate?.(stmt) === true ||
            someFieldStmtChild(stmt, {
                onExpr: predicate,
                onBlock: body => this.stmtsMatchExpr(body, predicate, stmtPredicate),
                includeStructMergeFallback: true
            })
        )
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
                    isEmptyGuard: expr => expr.kind === 'call' && expr.calleeName === 'isempty' && !this.isBuiltinShadowedInWorkspace(scope, 'isempty'),
                    hasSelfWorkspaceMutation: this.selfWorkspaceMutationScopes.has(scope.scopeKey)
                })
            bound.set(scope.scopeKey, {
                ...scope,
                persistentClassifications,
                hasSelfWorkspaceMutation: this.selfWorkspaceMutationScopes.has(scope.scopeKey),
                hasCallerWorkspaceMutation: this.callerMutationScopes.has(scope.scopeKey),
                hasBaseWorkspaceMutation: this.baseMutationScopes.has(scope.scopeKey)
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

    /** MATLAB permits a static method call through an instance. Only a private
     * method on the unchanged, known self receiver has a fixed target here. */
    privateStaticCall (sc: BoundScopeFieldIR, name: string): BoundScopeFieldIR | undefined {
        const self = sc.inputParams[0]
        if (self == null || !isTrackableLocalVar(sc, self) || sc.hasSelfWorkspaceMutation || sc.hasCallerWorkspaceMutation) return
        const writes = new Set<string>()
        collectWrittenVarsInStmts(sc.statements, writes)
        if (writes.has(self)) return
        for (const fn of this.fileIRs.get(sc.fileKey)?.scopes ?? []) {
            if (fn.shortName === name && fn.isClassMethod && fn.isStaticMethod && fn.scope instanceof MatlabFunctionScopeInfo &&
                !fn.scope.functionInfo.isPublic) return this.boundScopesByKey.get(fn.scopeKey)
        }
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

    /** A validator may supply a default error message before throwing. */
    rejects (sc: ScopeFieldIR, body: readonly FieldStmt[]): boolean {
        let statement = body[0]
        if (statement?.kind === 'branch' && statement.branchKind === 'if' &&
            statement.branches.length === 1 && !statement.hasElseOrOtherwise) {
            const { condExpr, body: init } = statement.branches[0]
            if (condExpr?.kind !== 'composite' || !/^nargin\s*<\s*\d+$/.test(condExpr.rawText) ||
                init.length !== 1 || init[0].kind !== 'assign' || init[0].lhs.kind !== 'var' ||
                init[0].rhs.kind !== 'literal') return false
            statement = body[1]
        }
        return statement?.kind === 'expr' && this.isDirectAlwaysThrowExpr(sc, statement.expr)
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

    /** A local binding used only as the callee of a resolved call cannot escape.
     * Accept the direct form and an inline mapping callback with the same binding. */
    isLocalHandleCall (scope: BoundScopeFieldIR, literal: FieldExpr): boolean {
        const [binding, use] = scope.statements
        if (scope.statements.length !== 2 || binding.kind !== 'assign' || binding.lhs.kind !== 'var' ||
            binding.rhs !== literal || use.kind !== 'assign' || use.lhs.kind !== 'var') return false
        const name = binding.lhs.name
        if (scope.outputParams.includes(name)) return false
        let call = use.rhs
        if (call.kind === 'call' && (call.calleeName === 'cellfun' || call.calleeName === 'arrayfun') &&
            !this.isBuiltinShadowedInWorkspace(scope, call.calleeName) && call.args[0]?.kind === 'anonymous_func') {
            call = call.args[0].bodyExpr
        }
        if (call.kind !== 'indexed_access' || call.base.kind !== 'var' || call.base.name !== name ||
            this.handle(scope, call) == null) return false
        // Reject any additional use, including passing the handle as an argument.
        return use.rawText.match(new RegExp('\\b' + name + '\\b', 'g'))?.length === 1
    }

    handle (scope: BoundScopeFieldIR, expr: Extract<FieldExpr, { kind: 'indexed_access' }>): BoundScopeFieldIR | undefined {
        if (expr.base.kind !== 'var' || expr.indexKind !== 'paren' || expr.trailingSegments.length > 0 ||
            scope.hasSelfWorkspaceMutation || scope.hasCallerWorkspaceMutation || !isTrackableLocalVar(scope, expr.base.name)) return
        const source = this.fileIRs.get(scope.fileKey)?.sourceIndex
        if (source == null) return
        const name = namedHandleAt(scope.scope, source, expr.base.name, expr.range.start)
        const target = name == null ? undefined : this.getBound(scope, name)
        if (typeof target === 'object') return target
    }

    private collectCandidateExprs (callerScope: ScopeFieldIR, calleeName: string): {
        readonly isAmbiguous?: boolean
        readonly localMatch?: FieldCallTarget
        readonly exactExpr?: string
        readonly wildcardExprs: readonly string[]
        readonly bareExpr?: string
        readonly candidateExprs: readonly string[]
    } {
        const fileScopes = this.fileIRs.get(callerScope.fileKey)?.scopes ?? []
        const scopeByKey = new Map<string, ScopeFieldIR>(fileScopes.map(s => [s.scopeKey, s]))
        const imports = callerScope.importTable.getScopeImports()
        const parts = calleeName.split('.')
        const leadName = parts[0]

        const importAmbiguous =
            imports.hasGlobalAmbiguity === true ||
            imports.ambiguousAliases?.has(leadName) === true ||
            (imports.hasGlobalAmbiguity === undefined && imports.isAmbiguous)
        if (importAmbiguous) {
            return { isAmbiguous: true, wildcardExprs: [], candidateExprs: [] }
        }

        // MATLAB precedence:
        // 1. Exact import (`import pkg.fn`) outranks nested and file-local functions.
        const exact = imports.exactByAlias.get(leadName)
        if (exact != null) {
            const exactExpr = parts.length > 1 ? `${exact}.${parts.slice(1).join('.')}` : exact
            return { exactExpr, wildcardExprs: [], candidateExprs: [exactExpr] }
        }

        // 2. Enclosing nested functions (innermost -> outermost) and file-local functions
        //    (excluding packaged primary functions, which cannot be called by bare name).
        if (!calleeName.includes('.')) {
            let cur: ScopeFieldIR | undefined = callerScope
            while (cur != null) {
                const directNested = fileScopes.find(s => s.parentScopeKey === cur?.scopeKey && s.shortName === calleeName)
                if (directNested != null) {
                    return { localMatch: directNested, wildcardExprs: [], candidateExprs: [] }
                }
                cur = cur.parentScopeKey != null ? scopeByKey.get(cur.parentScopeKey) : undefined
            }
            const localMatch = fileScopes.find(
                s => s.parentScopeKey == null &&
                    !s.isScriptGlobal &&
                    !s.isClassMethod &&
                    !(s.isPrimaryFunction && s.qualifiedName.includes('.')) &&
                    s.shortName === calleeName
            )
            if (localMatch != null) {
                return { localMatch, wildcardExprs: [], candidateExprs: [] }
            }
        }

        // 3. Wildcard imports (checked before bare fallback, including external wildcard hits so
        //    an external `pkgA.fn` stops fallback to a shadowed workspace `fn.m`).
        const wildcardExprs = imports.wildcardPrefixes.map(prefix => `${prefix}.${calleeName}`)

        const shouldProbeBare = (expr: string): boolean => {
            const exprParts = expr.split('.')
            const lastLower = exprParts[exprParts.length - 1].toLowerCase()
            const prevLower = exprParts.length >= 2 ? exprParts[exprParts.length - 2].toLowerCase() : null
            return this.workspaceResolvableNamesLower.has(lastLower) ||
                (prevLower != null && this.workspaceResolvableNamesLower.has(prevLower))
        }

        const bareExpr = shouldProbeBare(calleeName) ? calleeName : undefined
        const candidateExprs: string[] = [...wildcardExprs, ...(bareExpr != null ? [bareExpr] : [])]
        return { wildcardExprs, bareExpr, candidateExprs }
    }

    private async resolveCalls (scopes: ReadonlyMap<string, ScopeFieldIR>): Promise<void> {
        const scopeCallLists: Array<{ readonly sc: ScopeFieldIR, readonly names: Set<string> }> = []
        for (const sc of scopes.values()) {
            const names = new Set<string>()
            this.collectCallsInStmts(sc.statements, sc.localVarNames, names)
            for (const posDef of sc.positionalParamDefaults) {
                this.collectCallsInExpr(posDef.defaultExpr, sc.localVarNames, names)
            }
            for (const nvParam of sc.nameValueParams) {
                for (const fieldDecl of nvParam.fields) {
                    if (fieldDecl.defaultExpr != null) {
                        this.collectCallsInExpr(fieldDecl.defaultExpr, sc.localVarNames, names)
                    }
                }
            }
            scopeCallLists.push({ sc, names })
        }

        const rawMatlabRoot = this.deps.pathResolver?.getMatlabRoot != null
            ? await raceWithCancellation(
                this.deps.pathResolver.getMatlabRoot(),
                this.cancel?.cancellationToken
            )
            : null
        if (rawMatlabRoot != null && rawMatlabRoot.length > 0) {
            this.matlabRootKey = canonicalFileKey(toCanonicalFileUri(rawMatlabRoot)).replace(/[\\/]+$/, '')
        }

        // Pre-warm PathResolver in bounded batches when batch resolution is available
        // so large workspaces avoid O(files * identifiers) sequential MVM round-trips.
        const batchResolver = this.deps.pathResolver?.resolvePathsBatch
        if (batchResolver != null) {
            const seenBatchKeys = new Set<string>()
            const batchReqs: Array<{ readonly identifier: string, readonly contextFileUri: string, readonly scopeKey: string }> = []
            for (const { sc, names } of scopeCallLists) {
                for (const name of names) {
                    const { localMatch, candidateExprs } = this.collectCandidateExprs(sc, name)
                    if (localMatch != null) continue
                    for (const expr of candidateExprs) {
                        const dedupKey = `${sc.uri}|${expr}`
                        if (seenBatchKeys.has(dedupKey)) continue
                        seenBatchKeys.add(dedupKey)
                        batchReqs.push({ identifier: expr, contextFileUri: sc.uri, scopeKey: '' })
                    }
                }
            }
            const BATCH_CHUNK_SIZE = 250
            for (let start = 0; start < batchReqs.length; start += BATCH_CHUNK_SIZE) {
                if (this.cancel != null) {
                    await this.cancel.checkpointNow()
                }
                const chunk = batchReqs.slice(start, start + BATCH_CHUNK_SIZE)
                await raceWithCancellation(
                    batchResolver.call(this.deps.pathResolver, chunk),
                    this.cancel?.cancellationToken
                )
            }
        }

        for (const { sc, names } of scopeCallLists) {
            for (const name of names) {
                if (this.cancel != null) {
                    await this.cancel.checkpointNow()
                }
                const resolved = await this.resolveCallTarget(sc, name)
                this.resolvedCalls.set(FieldCallAnalysis.key(sc, name), resolved)
            }
        }
    }

    private async resolveCallTarget (callerScope: ScopeFieldIR, calleeName: string): Promise<FieldCallTarget> {
        const { isAmbiguous, localMatch, exactExpr, wildcardExprs, bareExpr } = this.collectCandidateExprs(callerScope, calleeName)
        if (isAmbiguous === true) {
            return 'ambiguous'
        }
        if (localMatch != null) {
            return localMatch
        }

        const cacheKey = FieldCallAnalysis.key(callerScope, calleeName)
        const probeTier = async (exprs: readonly string[], isImportedTier: boolean): Promise<{
            readonly matched: boolean
            readonly result: FieldCallTarget
        }> => {
            const resolvedTargets: ScopeFieldIR[] = []
            const seenScopeKeys = new Set<string>()
            let sawExternalMatch = false
            let sawUnavailableWorkspaceTarget = false
            for (const expr of exprs) {
                const res = await raceWithCancellation(
                    this.deps.pathResolver.resolvePath(expr, callerScope.uri, ''),
                    this.cancel?.cancellationToken
                )
                if (res.status === 'error') {
                    this._hadResolverErrors = true
                    this.shadowedWorkspaceBuiltins.add(cacheKey)
                    sawUnavailableWorkspaceTarget = true
                    continue
                }
                if (res.status === 'resolved') {
                    if (!this.deps.isUriInWorkspace(res.uri)) {
                        // A bare call resolving inside MATLAB's own installation (`matlabroot`, e.g.,
                        // `<matlabroot>/toolbox/matlab/.../setdiff.m` or `RandStream.m`) is the official
                        // MATLAB built-in/toolbox implementation, not a shadowing override.
                        if (isImportedTier || !this.isWithinMatlabRoot(res.uri)) {
                            this.shadowedWorkspaceBuiltins.add(cacheKey)
                        }
                        sawExternalMatch = true
                        continue
                    }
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

            if (sawUnavailableWorkspaceTarget) {
                return { matched: true, result: resolvedTargets.length > 0 ? 'ambiguous' : 'unavailable' }
            }
            if (resolvedTargets.length === 1 && !sawExternalMatch) {
                return { matched: true, result: resolvedTargets[0] }
            }
            if (resolvedTargets.length > 0) {
                return { matched: true, result: 'ambiguous' }
            }
            if (sawExternalMatch) {
                return { matched: true, result: 'external' }
            }
            return { matched: false, result: 'external' }
        }

        if (exactExpr != null) {
            return (await probeTier([exactExpr], true)).result
        }
        if (wildcardExprs.length > 0) {
            const wildcardRes = await probeTier(wildcardExprs, true)
            if (wildcardRes.matched) {
                return wildcardRes.result
            }
        }
        if (bareExpr != null) {
            return (await probeTier([bareExpr], false)).result
        }
        return 'external'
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
        if (expr.kind === 'literal' && expr.handleName != null) out.add(expr.handleName)
        if (expr.kind === 'call') {
            const first = expr.args[0]
            if (expr.calleeName === 'feval' && first?.kind === 'literal' && first.stringValue != null &&
                /^[A-Za-z]\w*(?:\.[A-Za-z]\w*)*$/.test(first.stringValue)) out.add(first.stringValue)
            out.add(expr.calleeName)
            if (expr.capturedCall != null) this.collectCallsInExpr(expr.capturedCall, localVars, out)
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

    private collectCallsInStmts (stmts: readonly FieldStmt[], localVars: ReadonlySet<string>, out: Set<string>): void {
        for (const s of stmts) {
            if (s.kind === 'loop' && s.loopKind === 'for' && s.isParfor !== true && s.loopVar != null) {
                out.add('char')
                out.add('string')
            } else if (s.kind === 'struct_merge') {
                for (const b of s.requiredBuiltins) {
                    out.add(b)
                }
            }
            someFieldStmtChild(s, {
                onExpr: expr => {
                    this.collectCallsInExpr(expr, localVars, out)
                    return false
                },
                onBlock: body => {
                    this.collectCallsInStmts(body, localVars, out)
                    return false
                },
                includeStructMergeFallback: true
            })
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
                if (sc.hasVarargin) {
                    initialAssigned.add('varargin')
                }
                for (const nv of sc.nameValueParams) {
                    initialAssigned.add(nv.paramName)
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
        if (expr.kind === 'literal' || expr.kind === 'anonymous_func' || expr.kind === 'short_circuit' || expr.kind === 'var' || expr.kind === 'name_value_arg') {
            return false
        }
        if (expr.kind === 'call') {
            return this.classifyBoundCallEffect(sc, expr) === 'possible_throw'
        }
        if (expr.kind === 'composite') {
            if (expr.transpose === true) {
                if (expr.subExprs.length !== 1) return true
                const sub = expr.subExprs[0]
                if (sub.kind === 'literal') {
                    return sub.handleName != null || (sub.scalarType !== 'numeric_or_logical' && sub.scalarType !== 'string')
                }
                if (sub.kind === 'composite' && sub.matrixShape != null) {
                    return this.mayThrowExprSelf(sc, sub)
                }
                return true
            }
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
            return !this.isProvenLogicalConvertibleLiteralExpr(expr.operand, false)
        }
        return true
    }

    private isProvenRealNonNaNNumericLiteral (expr: FieldExpr): boolean {
        if (expr.kind !== 'literal' || expr.scalarType !== 'numeric_or_logical' || expr.handleName != null) {
            return false
        }
        if (expr.logicalValue != null) {
            return true
        }
        if (expr.numericText != null) {
            return !/[ij]$/i.test(expr.numericText.trim())
        }
        return expr.numericValue != null && !Number.isNaN(expr.numericValue)
    }

    private isProvenLogicalConvertibleLiteralExpr (expr: FieldExpr, requireScalar: boolean): boolean {
        if (this.isProvenRealNonNaNNumericLiteral(expr)) {
            return true
        }
        if (expr.kind === 'unary_not') {
            return this.isProvenLogicalConvertibleLiteralExpr(expr.operand, requireScalar)
        }
        if (!requireScalar && expr.kind === 'composite' && expr.matrixShape != null) {
            return expr.subExprs.every(sub => this.isProvenRealNonNaNNumericLiteral(sub))
        }
        return false
    }

    private isKnownSafeScalarLogicalBuiltinCall (sc: ScopeFieldIR, expr: FieldExpr): boolean {
        if (expr.kind === 'isfield') {
            return true
        }
        if (expr.kind !== 'call') {
            return false
        }
        const lower = expr.calleeName.toLowerCase()
        if (
            lower !== 'isempty' && lower !== 'isstruct' && lower !== 'isnumeric' && lower !== 'isscalar' &&
            lower !== 'ischar' && lower !== 'isstring' && lower !== 'iscell' && lower !== 'islogical' &&
            lower !== 'strcmp' && lower !== 'strcmpi' && lower !== 'isequal' && lower !== 'isequaln' &&
            lower !== 'isa' && lower !== 'isreal' && lower !== 'isvector' && lower !== 'ismatrix' &&
            lower !== 'isrow' && lower !== 'iscolumn' && lower !== 'isobject' && lower !== 'isinteger' &&
            lower !== 'isfloat' && lower !== 'iscellstr'
        ) {
            return false
        }
        return this.getBound(sc, expr.calleeName) === 'external' &&
            !this.isBuiltinShadowedInWorkspace(sc, expr.calleeName) &&
            !sc.hasWildcardImport
    }

    private expressionMayThrow (sc: ScopeFieldIR, expr: FieldExpr, assigned: ReadonlySet<string>): boolean {
        if (expr.kind === 'literal' || expr.kind === 'anonymous_func') {
            return false
        }
        if (expr.kind === 'name_value_arg') {
            return this.expressionMayThrow(sc, expr.valueExpr, assigned)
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

    private controlExprMayThrow (
        sc: ScopeFieldIR,
        expr: FieldExpr,
        assigned: ReadonlySet<string>,
        scalarLocals: ReadonlySet<string>,
        isSwitchSelector = false,
        requireScalarLogical = false
    ): boolean {
        if (this.expressionMayThrow(sc, expr, assigned)) {
            return true
        }
        if (expr.kind === 'var') {
            // Struct locals cannot convert to logical or switch selectors and throw at runtime.
            return scalarLocals.has(expr.name)
        }
        if (expr.kind === 'literal') {
            if (isSwitchSelector) {
                return expr.scalarType !== 'numeric_or_logical' && expr.scalarType !== 'string'
            }
            return !this.isProvenRealNonNaNNumericLiteral(expr)
        }
        if (expr.kind === 'unary_not') {
            if (isSwitchSelector) {
                return !this.isProvenLogicalConvertibleLiteralExpr(expr.operand, true) &&
                    !this.isKnownSafeScalarLogicalBuiltinCall(sc, expr.operand)
            }
            return this.mayThrowExprSelf(sc, expr) ||
                this.controlExprMayThrow(sc, expr.operand, assigned, scalarLocals, false, requireScalarLogical)
        }
        if (expr.kind === 'short_circuit') {
            if (isSwitchSelector && (expr.operator === '&' || expr.operator === '|')) {
                return true
            }
            const isAnd = expr.operator === '&&' || expr.operator === '&'
            const operandNeedsScalar = requireScalarLogical || expr.operator === '&&' || expr.operator === '||' || isSwitchSelector
            let mayThrow = false
            for (const operand of expr.operands) {
                const outcome = this.analyzeExprOutcome(sc, operand)
                mayThrow ||= this.controlExprMayThrow(sc, operand, assigned, scalarLocals, false, operandNeedsScalar)
                if (alwaysThrowsOutcome(outcome) || (isAnd ? !outcome.canBeTrue : !outcome.canBeFalse)) {
                    break
                }
            }
            return mayThrow
        }
        if (this.isKnownSafeScalarLogicalBuiltinCall(sc, expr)) {
            return false
        }
        if (!isSwitchSelector && !requireScalarLogical && this.isProvenLogicalConvertibleLiteralExpr(expr, false)) {
            return false
        }
        return true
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
            if (this.isCleanCapturedEvalc(sc, expr)) {
                return expr.capturedCall != null && this.exprMayMutateWorkspace(sc, expr.capturedCall)
            }
            if (WORKSPACE_MUTATING_BUILTINS.has(expr.calleeName.toLowerCase()) && this.isUnshadowedBuiltin(sc, expr.calleeName)) {
                return true
            }
            if (this.isUnshadowedBuiltin(sc, expr.calleeName) && classifyIndirectWorkspaceMutationCall(expr.calleeName, expr.args) != null) {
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
    ): BlockThrowState {
        let sawNormalReturn = false
        let sawBreak = false
        let sawContinue = false
        let sawMayThrow = false
        let scalarLocals = new Set<string>(incomingScalarLocals)
        let assigned = new Set<string>(incomingAssigned)
        const clearFacts = (): void => {
            scalarLocals.clear()
            assigned.clear()
        }
        const recordNonScalarWrite = (name: string): void => {
            scalarLocals.delete(name)
            assigned.add(name)
        }
        const terminalOutcome = (allPathsThrow: boolean): BlockThrowState => ({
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
        const alwaysThrowOutcome = (): BlockThrowState => {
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
                    sawMayThrow ||= this.controlExprMayThrow(sc, stmt.switchExpr, assigned, scalarLocals, true)
                    if (this.exprMayMutateWorkspace(sc, stmt.switchExpr)) {
                        clearFacts()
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
                        const condMayThrow = stmt.branchKind === 'if'
                            ? this.controlExprMayThrow(sc, condition, branchFacts.assigned, branchFacts.scalarLocals)
                            : this.expressionMayThrow(sc, condition, branchFacts.assigned)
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
                    sawMayThrow ||= stmt.loopKind === 'while'
                        ? this.controlExprMayThrow(sc, stmt.iterOrCondExpr, assigned, scalarLocals)
                        : this.expressionMayThrow(sc, stmt.iterOrCondExpr, assigned)
                    if (this.exprMayMutateWorkspace(sc, stmt.iterOrCondExpr)) {
                        clearFacts()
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
                        recordNonScalarWrite(stmt.loopVar)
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
                    if (stmt.loopKind === 'for' && stmt.isParfor !== true && headerIsScalarStruct && isTrackableLocalVar(sc, stmt.loopVar) && !bodyMutatesWorkspace) {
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
                    clearFacts()
                } else if (
                    stmt.loopKind === 'for' &&
                    stmt.isParfor !== true &&
                    iterationCount?.kind === 'exact' &&
                    iterationCount.value === 1 &&
                    bodyOutcome.canFallThrough &&
                    !bodyOutcome.hasBreak &&
                    !bodyOutcome.hasContinue
                ) {
                    scalarLocals = new Set<string>(bodyState.scalarLocals)
                    assigned = new Set<string>(bodyState.assigned)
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
                        clearFacts()
                    } else {
                        for (const name of stmt.targets) {
                            scalarLocals.delete(name)
                            assigned.delete(name)
                        }
                    }
                } else if (stmt.kind === 'bare_load') {
                    clearFacts()
                } else if (stmt.kind === 'expr') {
                    if (this.exprMayMutateWorkspace(sc, stmt.expr)) {
                        clearFacts()
                    }
                } else if (stmt.kind === 'assign') {
                    if (
                        someAssignmentTargetExpr(stmt.lhs, e => this.exprMayMutateWorkspace(sc, e)) ||
                        this.exprMayMutateWorkspace(sc, stmt.rhs)
                    ) {
                        clearFacts()
                    } else if (stmt.lhs.kind === 'var') {
                        if (isTrackableLocalVar(sc, stmt.lhs.name) && this.isScalarStructExpr(stmt.rhs, scalarLocals)) {
                            scalarLocals.add(stmt.lhs.name)
                        } else {
                            scalarLocals.delete(stmt.lhs.name)
                        }
                        assigned.add(stmt.lhs.name)
                    } else {
                        const root = collectLhsRootVar(stmt.lhs)
                        if (root != null) {
                            if (
                                stmt.lhs.kind === 'dotted' &&
                                isTrackableLocalVar(sc, root) &&
                                scalarLocals.has(root)
                            ) {
                                assigned.add(root)
                            } else {
                                recordNonScalarWrite(root)
                            }
                        }
                    }
                } else if (stmt.kind === 'multi_assign') {
                    if (
                        stmt.targets.some(t => someAssignmentTargetExpr(t, e => this.exprMayMutateWorkspace(sc, e))) ||
                        this.exprMayMutateWorkspace(sc, stmt.rhs)
                    ) {
                        clearFacts()
                    } else {
                        for (const target of stmt.targets) {
                            const root = collectLhsRootVar(target)
                            if (root != null) {
                                recordNonScalarWrite(root)
                            }
                        }
                    }
                } else if (stmt.kind === 'struct_merge') {
                    if (this.exprMayMutateWorkspace(sc, stmt.srcExpr)) {
                        clearFacts()
                    } else {
                        recordNonScalarWrite(stmt.dstVar)
                        if (stmt.missingNamesOutput != null) recordNonScalarWrite(stmt.missingNamesOutput)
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
