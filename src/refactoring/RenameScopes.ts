// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import type { Position, Range } from 'vscode-languageserver'
import { MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo } from '../indexing/FileInfoIndex'
import { parseFunctionHeader } from '../indexing/FieldPathExtractor'
import { referenceLocationKey } from '../indexing/ReferenceOccurrences'
import type { RenameEditSet } from './RenameEditSet'
import {
    EMPTY_SCOPE_IMPORT_TABLE,
    ExactImportStatementItem,
    parseGlobalDeclarations,
    parsePersistentDeclarations,
    parseScopeImports,
    ScopeImportTable,
    skipHorizontalWhitespaceAndContinuations,
    getScopeUri,
    SourceIndex,
    splitClassRefComponents
} from '../indexing/MatlabSourceRecovery'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

export type LexicalBindingKind = 'variable' | 'explicit_import' | 'primary_function' | 'local_function' | 'nested_function'

export interface ValidatorScopeContext {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly importTable: ScopeImportTable
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
}

export function collectValidatorScopes (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null
): ValidatorScopeContext[] {
    const out: ValidatorScopeContext[] = []
    const fileKey = canonicalFileKey(codeInfo.uri)
    const globalImportTable = sourceIndex != null
        ? parseScopeImports(sourceIndex, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, codeInfo.uri)
        : EMPTY_SCOPE_IMPORT_TABLE
    out.push({
        scope: codeInfo.globalScopeInfo,
        scopeKey: 'global',
        importTable: globalImportTable,
        parentFunctionScopes: []
    })

    const visitFn = (
        fnScope: MatlabFunctionScopeInfo,
        parentTable: ScopeImportTable | undefined,
        parents: readonly MatlabFunctionScopeInfo[]
    ): void => {
        // Never visit aggregated external `@Class/method.m` scopes against the classdef's SourceIndex!
        if (canonicalFileKey(getScopeUri(fnScope)) !== fileKey) {
            return
        }
        const importTable = sourceIndex != null
            ? parseScopeImports(sourceIndex, fnScope, codeInfo.conditionalBlocks, parentTable, codeInfo.uri)
            : EMPTY_SCOPE_IMPORT_TABLE
        const scopeKey = `fn:${fnScope.range.start.line}:${fnScope.range.start.character}:${fnScope.declarationNameId.name}`
        out.push({
            scope: fnScope,
            scopeKey,
            importTable,
            parentFunctionScopes: parents
        })
        const nextParents = [...parents, fnScope]
        for (const nested of fnScope.functionScopes.values()) {
            if (nested.functionScopeInfo != null) {
                visitFn(
                    nested.functionScopeInfo,
                    importTable,
                    nextParents
                )
            }
        }
    }

    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            visitFn(fn.functionScopeInfo, undefined, [])
        }
    }
    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo
    if (classScope != null && classdefInfo != null) {
        for (const method of classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null && method.functionScopeInfo.parentScope === classdefInfo) {
                visitFn(method.functionScopeInfo, undefined, [])
            }
        }
    }
    return out
}

export function findEnclosingValidatorScope (
    scopes: readonly ValidatorScopeContext[],
    position: Position
): ValidatorScopeContext {
    let best = scopes[0]
    let bestSpan = Number.POSITIVE_INFINITY
    for (const ctx of scopes) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
            if (!isPositionWithinRange(position, ctx.scope.range)) {
                continue
            }
            const span = (ctx.scope.range.end.line - ctx.scope.range.start.line) * 100_000 +
                (ctx.scope.range.end.character - ctx.scope.range.start.character)
            if (span <= bestSpan) {
                bestSpan = span
                best = ctx
            }
        }
    }
    return best
}

export function collectOwnScopeBoundVariables (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): Set<string> {
    const vars = new Set<string>()
    for (const v of scope.variables.keys()) {
        vars.add(v)
    }
    for (const g of scope.globals) {
        vars.add(g)
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        for (const a of scope.inputArgs) {
            vars.add(a)
        }
        for (const o of scope.outputArgs) {
            vars.add(o)
        }
        if (sourceIndex != null) {
            for (const p of parsePersistentDeclarations(sourceIndex, scope).keys()) {
                vars.add(p)
            }
        }
    }
    return vars
}

function isRangeBefore (a: Range, b: Range): boolean {
    return a.start.line < b.start.line ||
        (a.start.line === b.start.line && a.start.character < b.start.character)
}

function earliestRange (ranges: ReadonlyArray<Range | null | undefined>): Range | undefined {
    let earliest: Range | undefined
    for (const range of ranges) {
        if (range != null && (earliest == null || isRangeBefore(range, earliest))) {
            earliest = range
        }
    }
    return earliest
}

interface ScopeVariableFacts {
    readonly explicitDeclarations: ReadonlyMap<string, Range>
    readonly assignments: ReadonlyMap<string, Range>
}

/**
 * Collects only the variable declarations and defining assignments needed to locate a conflicting
 * binding in `newName`. Explicit parameter, persistent, and global declarations in a scope take
 * precedence over assignments to the same name in that scope.
 */
function collectScopeVariableFacts (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex
): ScopeVariableFacts {
    const explicitDeclarations = new Map<string, Range>()
    const recordExplicit = (name: string | null, range: Range | null): void => {
        if (name == null || range == null) {
            return
        }
        const existing = explicitDeclarations.get(name)
        if (existing == null || isRangeBefore(range, existing)) {
            explicitDeclarations.set(name, range)
        }
    }

    if (scope instanceof MatlabFunctionScopeInfo) {
        const header = parseFunctionHeader(sourceIndex, scope)
        for (let i = 0; i < header.inputParams.length; i++) {
            recordExplicit(header.inputParams[i], header.inputParamRanges[i])
        }
        for (let i = 0; i < header.outputParams.length; i++) {
            recordExplicit(header.outputParams[i], header.outputParamRanges[i])
        }
        for (const [name, ranges] of parsePersistentDeclarations(sourceIndex, scope)) {
            recordExplicit(name, earliestRange(ranges) ?? null)
        }
    }
    if (scope.globals.size > 0) {
        for (const [name, ranges] of parseGlobalDeclarations(sourceIndex, scope)) {
            recordExplicit(name, earliestRange(ranges) ?? null)
        }
    }

    const assignments = new Map<string, Range>()
    for (const [name, info] of scope.variables) {
        if (explicitDeclarations.has(name)) {
            continue
        }
        const firstComponentRanges = info.definitions
            .filter(def => def.components.length > 0)
            .map(def => def.components[0].range)
        const earliest = earliestRange(firstComponentRanges)
        if (earliest != null) {
            assignments.set(name, earliest)
        }
    }
    return { explicitDeclarations, assignments }
}

/**
 * Resolves the defining identifier range for `name` in every validator scope, parent-first.
 * Nested scopes without their own explicit declaration share the nearest enclosing binding
 * (including shared reads/writes); a child parameter, persistent, or global starts a new binding.
 */
export function resolveScopeVariableBindings (
    scopes: readonly ValidatorScopeContext[],
    sourceIndex: SourceIndex,
    name: string
): Map<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, Range> {
    type Scope = MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    const factsByScope = new Map<Scope, ScopeVariableFacts>()
    const factsFor = (scope: Scope): ScopeVariableFacts => {
        let facts = factsByScope.get(scope)
        if (facts == null) {
            facts = collectScopeVariableFacts(scope, sourceIndex)
            factsByScope.set(scope, facts)
        }
        return facts
    }

    // A nested function that reads or writes `name` shares its nearest enclosing function's
    // binding unless that function declares `name` explicitly. Compute bottom-up the earliest
    // defining assignment in each unshielded subtree so a read-only parent resolves to the
    // child's defining assignment rather than letting each writer look independent.
    const immediateParent = new Map<Scope, Scope | undefined>()
    for (const ctx of scopes) {
        immediateParent.set(ctx.scope, ctx.parentFunctionScopes[ctx.parentFunctionScopes.length - 1])
    }
    const subtreeAssignment = new Map<Scope, Range>()
    for (let i = scopes.length - 1; i >= 0; i--) {
        const ctx = scopes[i]
        const facts = factsFor(ctx.scope)
        if (facts.explicitDeclarations.has(name)) {
            continue
        }
        const parent = immediateParent.get(ctx.scope)
        if (parent == null) {
            continue
        }
        const candidate = earliestRange([facts.assignments.get(name), subtreeAssignment.get(ctx.scope)])
        if (candidate == null) {
            continue
        }
        const existing = subtreeAssignment.get(parent)
        if (existing == null || isRangeBefore(candidate, existing)) {
            subtreeAssignment.set(parent, candidate)
        }
    }

    const bindingByScope = new Map<Scope, Range>()
    for (const ctx of scopes) {
        const facts = factsFor(ctx.scope)
        const ownExplicit = facts.explicitDeclarations.get(name)
        if (ownExplicit != null) {
            bindingByScope.set(ctx.scope, ownExplicit)
            continue
        }
        let inherited: Range | undefined
        for (let i = ctx.parentFunctionScopes.length - 1; i >= 0; i--) {
            const parentBinding = bindingByScope.get(ctx.parentFunctionScopes[i])
            if (parentBinding != null) {
                inherited = parentBinding
                break
            }
        }
        if (inherited != null) {
            bindingByScope.set(ctx.scope, inherited)
            continue
        }
        const ownAssignment = facts.assignments.get(name)
        if (ownAssignment != null) {
            bindingByScope.set(ctx.scope, ownAssignment)
            continue
        }
        const varInfo = ctx.scope.variables.get(name)
        if (varInfo != null) {
            const sharedDefinition = subtreeAssignment.get(ctx.scope)
            const firstRead = earliestRange(
                varInfo.references
                    .filter(ref => ref.components.length > 0)
                    .map(ref => ref.components[0].range)
            )
            const resolved = sharedDefinition ?? firstRead
            if (resolved != null) {
                bindingByScope.set(ctx.scope, resolved)
            }
        }
    }
    return bindingByScope
}

export function hasDirectNestedFunction (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    fnName: string
): boolean {
    return scope instanceof MatlabFunctionScopeInfo && scope.functionScopes.has(fnName)
}

export function hasNestedFunctionInScopeChain (
    ctx: ValidatorScopeContext,
    fnName: string
): boolean {
    if (ctx.scope instanceof MatlabFunctionScopeInfo) {
        if (ctx.scope.functionScopes.has(fnName)) {
            return true
        }
        for (const parent of ctx.parentFunctionScopes) {
            if (parent.functionScopes.has(fnName)) {
                return true
            }
        }
    }
    return false
}

export type ProposedExactImport =
    | { readonly kind: 'absent' }
    | { readonly kind: 'unique', readonly qualifiedName: string, readonly introduced: boolean }
    | { readonly kind: 'disputed', readonly competingItem: ExactImportStatementItem }

interface ScopeExactImportProjection {
    readonly proposed: ProposedExactImport
    readonly introducesDirectImport: boolean
    readonly introducesEffectiveImport: boolean
    readonly hasEffectiveExactImport: boolean
}

/**
 * Projects `oldName -> newName` for exact imports in one file without mutating source tables.
 * Direct same-scope claims on `newName` distinguish absent, unique, and disputed bindings so
 * import order never selects an arbitrary winner. Equal qualified names yield one binding.
 */
function projectExactImportsForRename (
    scopes: readonly ValidatorScopeContext[],
    oldName: string,
    newName: string,
    oldQualifiedName: string,
    newQualifiedName: string
): Map<ValidatorScopeContext['scope'], ScopeExactImportProjection> {
    const byScope = new Map<ValidatorScopeContext['scope'], ScopeExactImportProjection>()
    for (const ctx of scopes) {
        const effectiveItems = ctx.importTable.getEffectiveExactItems()
        const oldDirect = effectiveItems.find(item => !item.isInherited && item.alias === oldName && item.qualifiedName === oldQualifiedName)
        const competingDirect = effectiveItems.find(item => !item.isInherited && item.alias === newName)
        const introducesDirectImport = oldDirect != null

        let proposed: ProposedExactImport
        if (!introducesDirectImport) {
            proposed = competingDirect != null
                ? { kind: 'unique', qualifiedName: competingDirect.qualifiedName, introduced: false }
                : { kind: 'absent' }
        } else if (competingDirect == null || competingDirect.qualifiedName === newQualifiedName) {
            proposed = { kind: 'unique', qualifiedName: newQualifiedName, introduced: true }
        } else {
            proposed = { kind: 'disputed', competingItem: competingDirect }
        }

        const effectiveExact = ctx.importTable.getScopeImports().exactByAlias
        const introducesEffectiveImport = effectiveExact.get(oldName) === oldQualifiedName
        byScope.set(ctx.scope, {
            proposed,
            introducesDirectImport,
            introducesEffectiveImport,
            hasEffectiveExactImport: effectiveExact.has(newName) || introducesEffectiveImport
        })
    }
    return byScope
}

type LexicalStep1Or2Result =
    | { readonly winner: 'variable' }
    | { readonly winner: 'exact_import', readonly qualifiedName: string }
    | { readonly winner: 'disputed' }
    | { readonly winner: 'none' }

/**
 * Resolves lexical Step 1 (variables) vs Step 2 (exact imports) walking outward from `ctx`
 * through enclosing nested-function parents. A nested function's own exact `import pkg.x`
 * suppresses an UNSHARED outer variable `x`, so each scope checks `ownVars` and then `ownExact`.
 * A disputed alias stops the lookup without falling through to lower-precedence steps.
 */
export function resolveLexicalStep1Or2 (
    ctx: ValidatorScopeContext,
    name: string,
    exactImportByScope: ReadonlyMap<ValidatorScopeContext['scope'], { readonly proposed: ProposedExactImport }>,
    sourceIndex: SourceIndex | null
): LexicalStep1Or2Result {
    const chain: Array<ValidatorScopeContext['scope']> = [ctx.scope]
    for (let idx = ctx.parentFunctionScopes.length - 1; idx >= 0; idx--) {
        chain.push(ctx.parentFunctionScopes[idx])
    }
    const resolveOwnExact = (scope: ValidatorScopeContext['scope']): { readonly winner: 'exact_import', readonly qualifiedName: string } | { readonly winner: 'disputed' } | { readonly winner: 'none' } => {
        const own = exactImportByScope.get(scope)?.proposed
        if (own == null || own.kind === 'absent') {
            return { winner: 'none' }
        }
        return own.kind === 'disputed' ? { winner: 'disputed' } : { winner: 'exact_import', qualifiedName: own.qualifiedName }
    }
    for (const frame of chain) {
        const ownVars = collectOwnScopeBoundVariables(frame, sourceIndex)
        if (ownVars.has(name)) {
            return { winner: 'variable' }
        }
        const exact = resolveOwnExact(frame)
        if (exact.winner !== 'none') {
            return exact
        }
    }
    return { winner: 'none' }
}

interface ScopeImportPrecedenceState {
    step12?: LexicalStep1Or2Result
    uneditedBareRanges?: readonly Range[]
}

/**
 * Attempt-local import precedence for one file. Lexical winners and unedited references are
 * computed at most once per scope and shared by every validation pass for that scope.
 */
export class FileImportPrecedenceAnalysis {
    readonly projection: ReadonlyMap<ValidatorScopeContext['scope'], ScopeExactImportProjection>
    private readonly scopeStates = new Map<ValidatorScopeContext['scope'], ScopeImportPrecedenceState>()

    constructor (
        private readonly scopes: readonly ValidatorScopeContext[],
        private readonly codeInfo: MatlabCodeInfo,
        private readonly uri: string,
        private readonly sourceIndex: SourceIndex | null,
        oldName: string,
        private readonly newName: string,
        oldQualifiedName: string,
        newQualifiedName: string,
        private readonly edits: RenameEditSet
    ) {
        this.projection = projectExactImportsForRename(scopes, oldName, newName, oldQualifiedName, newQualifiedName)
    }

    resolve (ctx: ValidatorScopeContext): LexicalStep1Or2Result {
        const state = this.getState(ctx)
        state.step12 ??= resolveLexicalStep1Or2(
            ctx, this.newName, this.projection, this.sourceIndex
        )
        return state.step12
    }

    getUneditedBareReferences (ctx: ValidatorScopeContext): readonly Range[] {
        const state = this.getState(ctx)
        state.uneditedBareRanges ??= collectUneditedBareReferencesInScope(
            ctx, this.codeInfo, this.uri, this.sourceIndex, this.newName, this.edits, this.scopes
        )
        return state.uneditedBareRanges
    }

    private getState (ctx: ValidatorScopeContext): ScopeImportPrecedenceState {
        let state = this.scopeStates.get(ctx.scope)
        if (state == null) {
            state = {}
            this.scopeStates.set(ctx.scope, state)
        }
        return state
    }
}

export function hasLocalFunctionInFile (
    codeInfo: MatlabCodeInfo,
    fnName: string,
    excludeOwnPrimaryName?: string
): boolean {
    for (const [name, fnInfo] of codeInfo.globalScopeInfo.functionScopes.entries()) {
        if (name !== fnName) {
            continue
        }
        if (excludeOwnPrimaryName != null && fnInfo.isPublic && name === excludeOwnPrimaryName) {
            continue
        }
        if (!fnInfo.isMethod && (!fnInfo.isPublic || codeInfo.package.length === 0)) {
            return true
        }
    }
    return false
}

export function bindingConflictMessage (
    bindingKind: LexicalBindingKind,
    oldName: string,
    newName: string,
    targetUri: string,
    ctx: ValidatorScopeContext,
    importQualifiedName?: string
): string {
    switch (bindingKind) {
        case 'variable':
            return `Variable or parameter "${newName}" already exists in scope "${ctx.scopeKey}".`
        case 'explicit_import':
            return `Name "${newName}" collides with explicit import "${importQualifiedName ?? newName}" in scope "${ctx.scopeKey}".`
        case 'primary_function':
            return `Renaming "${oldName}" to "${newName}" would shadow the file's primary function "${newName}".`
        case 'local_function':
            return `File-local function "${newName}" already exists in "${path.basename(tryGetNormalizedFsPath(targetUri) ?? targetUri)}".`
        case 'nested_function':
            return `Nested function "${newName}" already exists in scope "${ctx.scopeKey}".`
    }
}

/**
 * Collects all unedited bare leading references to `name` within `ctx.scope`, covering BOTH
 * `ctx.scope.functionOrUnboundReferences` AND single-component `codeInfo.classReferences`
 * (e.g., constructor calls `New()` or class-qualified calls `New.foo()`), excluding
 * `classdef` superclass declarations, dot-preceded segments, and already-edited locations.
 */
export function collectUneditedBareReferencesInScope (
    ctx: ValidatorScopeContext,
    codeInfo: MatlabCodeInfo,
    fileUri: string,
    sourceIndex: SourceIndex | null,
    name: string,
    edits: RenameEditSet,
    fileScopes: readonly ValidatorScopeContext[]
): Range[] {
    const out: Range[] = []
    const seen = new Set<string>()
    const add = (r: Range): void => {
        const rk = referenceLocationKey({ uri: fileUri, range: r })
        if (edits.has(rk) || seen.has(rk)) {
            return
        }
        if (isPrecededByMemberDot(sourceIndex, r)) {
            return
        }
        seen.add(rk)
        out.push(r)
    }

    const bareRefs = ctx.scope.functionOrUnboundReferences.get(name)
    if (bareRefs != null) {
        for (const ref of bareRefs.references) {
            if (ref.components.length === 0 || ref.components[0].name !== name) {
                continue
            }
            add(ref.components[0].range)
        }
    }

    const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            if (classdefInfo?.baseClasses.some(bc => isPositionWithinRange(classRef.range.start, bc.range)) === true) {
                continue
            }
            const comps = sourceIndex != null ? splitClassRefComponents(sourceIndex, classRef) : [classRef]
            if (comps.length === 0 || comps[0].name !== name || isPrecededByQuestionMark(sourceIndex, comps[0].range)) {
                continue
            }
            if (findEnclosingValidatorScope(fileScopes, comps[0].range.start).scopeKey !== ctx.scopeKey) {
                continue
            }
            add(comps[0].range)
        }
    }

    return out
}

/**
 * Inspects whether a bare identifier at `range` in `sourceIndex` is invoked as a call
 * with one or more non-primitive arguments that could trigger Step 7 MATLAB object-function
 * dispatch (`fn(arg)`).
 *
 * Returns:
 * - `'no_args'` for `fn()`, `@fn`, or bare non-call reference without arguments
 * - `'primitive_only'` when every argument is a numeric/char/string literal
 * - `'may_pass_object'` when an argument expression could evaluate to a class instance
 */
export function classifyBareCallArgumentsForObjectDispatch (
    sourceIndex: SourceIndex | null,
    range: Range
): 'no_args' | 'primitive_only' | 'may_pass_object' {
    if (sourceIndex == null) {
        return 'may_pass_object'
    }
    if (sourceIndex.isPrecededByAtSign(range)) {
        return 'no_args'
    }
    const text = sourceIndex.text
    let i = skipHorizontalWhitespaceAndContinuations(text, sourceIndex.positionToOffset(range.end)).offset
    if (i >= text.length) {
        return 'no_args'
    }
    // Command syntax (`fn arg1 arg2`) passes char vectors (primitive); statement terminators mean zero args
    if (text[i] !== '(') {
        const ch = text[i]
        if (ch === '\n' || ch === '\r' || ch === ';' || ch === ',' || ch === '%' || ch === ')' || ch === ']' || ch === '}') {
            return 'no_args'
        }
        return 'primitive_only'
    }
    i += 1
    let depth = 1
    const argStart = i
    let argEnd = -1
    let inSingle = false
    let inDouble = false
    while (i < text.length && depth > 0) {
        const ch = text[i]
        if (inSingle) {
            if (ch === '\'') {
                if (text[i + 1] === '\'') {
                    i += 2
                    continue
                }
                inSingle = false
            }
            i += 1
            continue
        }
        if (inDouble) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    i += 2
                    continue
                }
                inDouble = false
            }
            i += 1
            continue
        }
        if (ch === '%') {
            while (i < text.length && text[i] !== '\n') {
                i += 1
            }
            continue
        }
        if (ch === '"') {
            inDouble = true
            i += 1
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? text[i - 1] : ''
            if (!/[A-Za-z0-9_)\]}."']/.test(prev)) {
                inSingle = true
            }
            i += 1
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth -= 1
            if (depth === 0) {
                argEnd = i
                break
            }
        }
        i += 1
    }
    if (argEnd < 0) {
        return 'may_pass_object'
    }
    const inner = text.slice(argStart, argEnd).trim()
    if (inner.length === 0) {
        return 'no_args'
    }
    // Check if every top-level comma-separated argument is a simple numeric/string/char/logical literal
    const args = inner.split(',').map(s => s.trim())
    const PRIMITIVE_LIT_RE = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?[ij]?|'[^']*'|"[^"]*"|true|false|\[\s*\])$/
    if (args.length > 0 && args.every(a => PRIMITIVE_LIT_RE.test(a))) {
        return 'primitive_only'
    }
    return 'may_pass_object'
}

/**
 * Checks whether a reference site at `range` is preceded by a `.` (i.e. it is a qualified
 * member or package segment like `pkg.foo` or `Class.foo`, NOT a bare leading identifier).
 */
export function isPrecededByMemberDot (sourceIndex: SourceIndex | null, range: Range): boolean {
    if (sourceIndex == null) {
        return false
    }
    let idx = sourceIndex.positionToOffset(range.start) - 1
    while (idx >= 0 && (sourceIndex.text[idx] === ' ' || sourceIndex.text[idx] === '\t')) {
        idx -= 1
    }
    return idx >= 0 && sourceIndex.text[idx] === '.' && !(idx >= 2 && sourceIndex.text.slice(idx - 2, idx + 1) === '...')
}

function isPrecededByQuestionMark (sourceIndex: SourceIndex | null, range: Range): boolean {
    if (sourceIndex == null) {
        return false
    }
    let idx = sourceIndex.positionToOffset(range.start) - 1
    while (idx >= 0 && (sourceIndex.text[idx] === ' ' || sourceIndex.text[idx] === '\t')) {
        idx -= 1
    }
    return idx >= 0 && sourceIndex.text[idx] === '?'
}
