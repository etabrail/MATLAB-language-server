// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import { Position } from 'vscode-languageserver'
import {
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from './FileInfoIndex'
import { toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import {
    ActiveImportsSnapshot,
    functionScopeHasShadowingDeclaration,
    getDirectPresumedClassInstanceName,
    hasSingleExplicitParameter,
    isExplicitFirstParameter,
    parsePersistentDeclarations,
    ScopeImportTable,
    ScopedVisitContext,
    SourceIndex
} from './MatlabSourceRecovery'
import { testClass } from './ScopedExecution'
import { isPositionGreaterThan } from '../utils/PositionUtils'
import type { TargetResolutionDependencies } from './ReferenceSearchTypes'

function hasSingleWholeVarDefinition (
    scope: MatlabFunctionScopeInfo,
    varName: string
): boolean {
    const definitions = scope.variables.get(varName)?.definitions
    return definitions != null && definitions.filter(d => d.components.length === 1).length === 1
}

function isClassInstanceParameter (
    scope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null,
    classdefInfo?: MatlabClassdefInfo
): boolean {
    if (getDirectPresumedClassInstanceName(scope) !== varName) {
        return false
    }
    if (scope.functionInfo.isConstructor) {
        return true
    }
    if (varName === 'varargin' || sourceIndex == null) {
        return false
    }
    if (hasSingleExplicitParameter(sourceIndex, scope, varName)) {
        return true
    }
    // Parameterized `methods (Test)` methods on a concrete `matlab.unittest.TestCase` subclass
    // always receive the TestCase instance as explicit parameter 1 (rejecting leading `~`).
    if (classdefInfo != null && isExplicitFirstParameter(sourceIndex, scope, varName) && testClass(sourceIndex, scope) === classdefInfo) {
        return true
    }
    return false
}

export function isUnmodifiedInstanceReceiver (
    scope: MatlabFunctionScopeInfo,
    name: string,
    source: SourceIndex | null,
    classdefInfo?: MatlabClassdefInfo
): boolean {
    return isClassInstanceParameter(scope, name, source, classdefInfo) &&
        hasSingleWholeVarDefinition(scope, name) &&
        !hasDescendantNestedWriteToVar(scope, name, source)
}

export function hasTrailingAtOperator (source: SourceIndex | null, afterPos: Position): boolean {
    if (source == null) {
        return false
    }
    const text = source.text
    let i = source.positionToOffset(afterPos)
    while (i < text.length) {
        const ch = text[i]
        if (ch === ' ' || ch === '\t') {
            i += 1
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i + 3)
            if (nl < 0) {
                return false
            }
            i = nl + 1
            continue
        }
        return ch === '@'
    }
    return false
}

function hasDescendantNestedWriteToVar (
    parentScope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    for (const nestedInfo of parentScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, nestedScope).has(varName)) {
            continue
        }
        const varInfo = nestedScope.variables.get(varName)
        if (varInfo?.definitions.some(d => d.components.length === 1) === true) {
            return true
        }
        if (hasDescendantNestedWriteToVar(nestedScope, varName, sourceIndex)) {
            return true
        }
    }
    return false
}

export function hasDescendantNestedReferenceToVar (
    parentScope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    for (const nestedInfo of parentScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, nestedScope).has(varName)) {
            continue
        }
        const varInfo = nestedScope.variables.get(varName)
        if (varInfo != null && (varInfo.references.length > 0 || varInfo.definitions.length > 0)) {
            return true
        }
        if (hasDescendantNestedReferenceToVar(nestedScope, varName, sourceIndex)) {
            return true
        }
    }
    return false
}

type LocalFunctionOrMethodBinding =
    | { kind: 'function', fnInfo: MatlabFunctionInfo }
    | { kind: 'method', methodInfo: MatlabFunctionInfo, name: string }
    | { kind: 'ambiguous_import', reason: string }
    | null

/**
 * Checks whether a bare function/unbound name is bound locally in `scope` (either
 * by a local/nested function declaration or by a function-syntax instance method call),
 * respecting MathWorks Function Precedence Order:
 * explicit `import` > outer nested / file-local functions > wildcard `import` > object methods,
 * while a direct nested function inside an inner scope overrides an outer inherited `import`.
 *
 * Returns `{ kind: 'ambiguous_import', reason }` whenever an own or intervening
 * ambiguous `import` (e.g. dynamic `import(pkg)`, conditional `import`, or `clear import`)
 * prevents definite local/nested binding.
 */
export function isCallableLocallyInFile (
    fnInfo: MatlabFunctionInfo | undefined,
    codeInfo: MatlabCodeInfo
): fnInfo is MatlabFunctionInfo & { readonly functionScopeInfo: MatlabFunctionScopeInfo } {
    return fnInfo?.functionScopeInfo != null &&
        !fnInfo.isMethod &&
        !(fnInfo.isPublic && codeInfo.package.length > 0)
}

export function findLocalFunctionOrMethodBinding (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo
): LocalFunctionOrMethodBinding {
    // Top-level script: explicit import (or own ambiguous import) prevents definite local binding
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (ctx.importTable.getOwnExactByAlias().has(name)) {
            return null
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        const callableGlobalFn = isCallableLocallyInFile(globalFn, codeInfo) ? globalFn : undefined
        if (ctx.importTable.hasOwnAmbiguity) {
            return {
                kind: 'ambiguous_import',
                reason: ctx.importTable.getScopeImports().ambiguityReasons.join(' ')
            }
        }
        if (callableGlobalFn != null) {
            return { kind: 'function', fnInfo: callableGlobalFn }
        }
        return null
    }

    // 1. Walk innermost -> outermost function scopes: at each lexical level, check own
    //    explicit import AND own ambiguity BEFORE accepting
    //    a direct or outer nested/local binding.
    let firstArgDeclared = false
    let presumedClassInstance = false
    let ambiguousImportReason: string | null = null

    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        if (fnImports.getOwnExactByAlias().has(name)) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            // Same-scope conflict with a direct nested function is already flagged in fnImports.hasOwnAmbiguity
            if (fnImports.hasOwnAmbiguity && fnScope.functionScopes.has(name)) {
                return { kind: 'ambiguous_import', reason: fnImports.getScopeImports().ambiguityReasons.join(' ') }
            }
            return null
        }
        if (fnImports.hasOwnAmbiguity && ambiguousImportReason == null) {
            ambiguousImportReason = fnImports.getScopeImports().ambiguityReasons.join(' ')
        }
        const nested = fnScope.functionScopes.get(name)
        if (nested?.functionScopeInfo != null) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'function', fnInfo: nested }
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            if (getDirectPresumedClassInstanceName(fnScope) === firstArgIdName) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    // 2. Check global scope functions (unpacked primary + local helpers in this file)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (isCallableLocallyInFile(globalFn, codeInfo)) {
        if (ambiguousImportReason != null) {
            return { kind: 'ambiguous_import', reason: ambiguousImportReason }
        }
        return { kind: 'function', fnInfo: globalFn }
    }

    // 3. Check function-syntax method call (`methodName(obj, ...)`)
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'method', methodInfo: method, name }
        }
    }

    return null
}

/**
 * Generates ordered source-faithful candidate expressions to resolve for a usage expression
 * considering active scope imports (exact imports -> matching wildcard imports -> direct).
 */
export function buildImportExpandedExpressions (
    rawComponents: readonly string[],
    activeImports: ActiveImportsSnapshot
): string[] {
    const expressions: string[] = []
    const pushUnique = (expr: string): void => {
        if (!expressions.includes(expr)) {
            expressions.push(expr)
        }
    }

    const first = rawComponents[0]
    const rest = rawComponents.slice(1)
    const tailSuffix = rest.length > 0 ? `.${rest.join('.')}` : ''

    // 1. Exact import for first component (takes precedence in MATLAB and NEVER falls back
    //    to wildcard imports or unrelated on-path symbols if the exact target does not exist)
    const exactMatch = activeImports.exactByAlias.get(first)
    if (exactMatch != null) {
        pushUnique(`${exactMatch}${tailSuffix}`)
        return expressions
    }

    // 2. Wildcard imports in scope order (MATLAB DOES fall back from wildcard misses to direct)
    for (const prefix of activeImports.wildcardPrefixes) {
        pushUnique(`${prefix}.${rawComponents.join('.')}`)
    }

    // 3. Direct source-spelled expression
    pushUnique(rawComponents.join('.'))

    return expressions
}

/** Resolve a bare name in its caller's private folder before consulting the
 * MATLAB path. Local bindings and active imports are handled by the caller. */
export function indexedPrivateFunction (
    name: string, callerUri: string, deps: Pick<TargetResolutionDependencies, 'fileInfoIndex' | 'trackedView'>
): { info: MatlabCodeInfo, fn: MatlabFunctionScopeInfo } | undefined {
    if (name.includes('.')) return undefined
    const caller = tryGetNormalizedFsPath(callerUri)
    if (caller == null) return undefined
    const uri = toCanonicalFileUri(path.join(path.dirname(caller), 'private', name + '.m'))
    const entry = deps.trackedView != null ? deps.trackedView.getEntry(uri) : deps.fileInfoIndex.getEntry(uri)
    const info = entry?.codeInfo
    const primary = info?.globalScopeInfo.functionScopes.get(name)
    if (entry?.status !== 'ok' || info == null || primary?.isPublic !== true || primary.isMethod ||
        primary.functionScopeInfo == null) return undefined
    return { info, fn: primary.functionScopeInfo }
}

export interface RunBindingSuppressionContext {
    /**
     * Map from `${canonicalFileKey}|${scopeKey}` -> list of `{ varName, afterPos }` injected by
     * resolved `run(...)` calls in that scope (suppressing false-positive workspace calls after `run`).
     */
    readonly scriptInjectedVarsAfterRunByScope: ReadonlyMap<string, ReadonlyArray<{ varName: string, afterPos: Position }>>
    /**
     * Map from script `canonicalFileKey` -> Set of variable names injected by callers of `run(script)`.
     */
    readonly callerInjectedVarsByScriptKey: ReadonlyMap<string, ReadonlySet<string>>
    /**
     * Map from `${canonicalFileKey}|${scopeKey}` -> positions after which an unresolved `run(...)` or
     * `eval*` call could have overwritten arbitrary local variables (invalidating typed receivers).
     */
    readonly unresolvedRunOrEvalAfterByScope: ReadonlyMap<string, readonly Position[]>
}

export function isSuppressedByRunInjection (
    fileKey: string,
    scopeKey: string,
    leadingName: string,
    sitePos: Position,
    suppression?: RunBindingSuppressionContext
): boolean {
    if (suppression == null) {
        return false
    }
    const afterRuns = suppression.scriptInjectedVarsAfterRunByScope.get(`${fileKey}|${scopeKey}`)
    if (afterRuns != null) {
        for (const item of afterRuns) {
            if (item.varName === leadingName && isPositionGreaterThan(sitePos, item.afterPos)) {
                return true
            }
        }
    }
    if (scopeKey === 'global') {
        const callerVars = suppression.callerInjectedVarsByScriptKey.get(fileKey)
        if (callerVars?.has(leadingName) === true) {
            return true
        }
    }
    return false
}

export function isVarTaintedByRunOrEvalAt (
    fileKey: string,
    scopeKey: string,
    varName: string,
    sitePos: Position,
    suppression?: RunBindingSuppressionContext
): boolean {
    if (suppression == null) {
        return false
    }
    if (isSuppressedByRunInjection(fileKey, scopeKey, varName, sitePos, suppression)) {
        return true
    }
    const unresolvedPositions = suppression.unresolvedRunOrEvalAfterByScope.get(`${fileKey}|${scopeKey}`)
    if (unresolvedPositions != null) {
        for (const pos of unresolvedPositions) {
            if (isPositionGreaterThan(sitePos, pos)) {
                return true
            }
        }
    }
    return false
}
