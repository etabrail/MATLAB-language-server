// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import { MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo, NamedRange } from './FileInfoIndex'
import { RecordedReferenceOccurrence } from './ReferenceOccurrences'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import {
    ActiveImportsSnapshot,
    findEnclosingScopeContext,
    functionScopeHasShadowingDeclaration,
    getDirectPresumedClassInstanceName,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    ScopeImportTable,
    ScopedVisitContext,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import {
    analyzeFileMetaClassReferences,
    FileDynamicDispatchAnalysis,
    isPrimitiveTypeProvablyIncompatible,
    isWorkspaceClassKeyProvablyIncompatible,
    parseTypedProperties
} from './DynamicDispatchAnalyzer'
import {
    ClassNameResolutionDeps,
    hasScopeDynamicTaint,
    resolveClassByName,
    resolveStaticReceiverClass
} from './StaticReceiverTypeResolver'
import {
    TestMethodTargetDescriptor,
    WorkspaceTargetDescriptor,
    StaticMethodTargetDescriptor,
    isStaticMethodTarget
} from './ReferenceTarget'
import type { UnresolvedCandidateInfo } from './ReferenceSearchTypes'
import type { PreparedFile } from './ReferenceFiles'
import {
    isUnmodifiedInstanceReceiver,
    isCallableLocallyInFile,
    buildImportExpandedExpressions,
    RunBindingSuppressionContext,
    isSuppressedByRunInjection,
    isVarTaintedByRunOrEvalAt
} from './ReferenceBindings'
import {
    inspectChainedOrDynamicReceiverAccess,
    skipForwardWsAndContinuations,
    isDirectDynamicLhsAssignment,
    isProvablyValueProducingExpression
} from './ReceiverExpressions'
import {
    StaticMatchClassDescriptor,
    ExternalStaticMatchClassDescriptor,
    StaticInheritanceContext
} from './StaticMethodInheritance'

function belongsToClass (file: PreparedFile, classKey: string): boolean {
    return file.key === classKey || file.associatedClassKey === classKey
}

function isLocallyShadowedBareName (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    targetDefKey: string,
    sourceIndex: SourceIndex | null = null,
    isFunctionHandle: boolean = false
): boolean {
    const scopeHasVariableBinding = (fnScope: MatlabFunctionScopeInfo): boolean => (
        !isFunctionHandle && (
            fnScope.variables.has(name) ||
            fnScope.globals.has(name) ||
            fnScope.inputArgs.has(name) ||
            fnScope.outputArgs.has(name) ||
            (sourceIndex != null && parsePersistentDeclarations(sourceIndex, fnScope).has(name))
        )
    )

    // Top-level script: explicit imports (and own ambiguous imports) beat script-local functions
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (!isFunctionHandle && (ctx.scope.variables.has(name) || ctx.scope.globals.has(name))) {
            return true
        }
        if (
            ctx.importTable.getOwnExactByAlias().has(name) ||
            ctx.importTable.hasOwnAmbiguity
        ) {
            return false
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        if (isCallableLocallyInFile(globalFn, codeInfo)) {
            const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
            if (!isTargetSelfPrimary) {
                return true
            }
        }
        return false
    }

    // 1. Walk innermost -> outermost function scopes: an own-scope variable beats an own exact import,
    //    while an own exact import suppresses unshared outer variables, outer nested functions, and
    //    file-local functions.
    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
    let firstArgDeclared = false
    let presumedClassInstance = false
    let hasInnerAmbiguousImport = false

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        if (scopeHasVariableBinding(fnScope)) {
            return true
        }
        if (fnImports.getOwnExactByAlias().has(name)) {
            return false
        }
        // Record same-scope ambiguity BEFORE checking direct nested functions so
        // `import(pkg)` or `import pkgA.foo` in the same scope as `function foo()` never
        // falsely claims definite local shadowing.
        if (fnImports.hasOwnAmbiguity) {
            hasInnerAmbiguousImport = true
        }
        if (fnScope.functionScopes.has(name)) {
            return !hasInnerAmbiguousImport
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
            if (
                assocClassdef != null &&
                fnScope.parentScope === assocClassdef &&
                sourceIndex != null &&
                firstArgIdName !== 'varargin' &&
                isUnmodifiedInstanceReceiver(fnScope, firstArgIdName, sourceIndex) &&
                !hasScopeDynamicTaint(fnScope)
            ) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    if (hasInnerAmbiguousImport) {
        return false
    }

    // 2. Local helper function in globalScope shadows wildcard imports and external symbols
    //    (Note: packaged primary functions and @Class methods are NOT callable by bare name,
    //    and in target's OWN file, the primary public function is NOT shadowing itself!)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (isCallableLocallyInFile(globalFn, codeInfo)) {
        const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
        if (!isTargetSelfPrimary) {
            return true
        }
    }

    // 3. Function-syntax method call on presumed class instance shadows external functions
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            return true
        }
    }

    return false
}

export interface CandidateToVerify {
    readonly uri: string
    readonly range: Range
    readonly scopeKey: string
    readonly rawExpression: string
    readonly resolveExpressions: string[]
    readonly expectedTargetKey: string
    readonly directSameFileMatch: boolean
    readonly includeMatchWhenAmbiguous: boolean
    readonly ambiguousReason?: string
    readonly matchSource?: RecordedReferenceOccurrence['role']
}

/**
 * Checks whether an active wildcard import prefix could plausibly import `targetQualifiedName`
 * given `rawComponents`.
 */
function isWildcardPlausibleForTarget (
    wildcardPrefix: string,
    rawComponents: readonly string[],
    targetQualifiedName: string
): boolean {
    const expanded = `${wildcardPrefix}.${rawComponents.join('.')}`
    return expanded === targetQualifiedName
}

function isSuffixOfQualifiedName (components: readonly string[], targetQualifiedName: string): boolean {
    const joined = components.join('.')
    if (joined === targetQualifiedName) {
        return true
    }
    return targetQualifiedName.endsWith(`.${joined}`)
}

export async function collectCandidatesForFile (
    file: PreparedFile,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    runSuppression: RunBindingSuppressionContext,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    externalStaticMatchClasses: readonly ExternalStaticMatchClassDescriptor[],
    staticInheritance?: StaticInheritanceContext,
    receiverResolutionDeps?: ClassNameResolutionDeps
): Promise<{ candidates: CandidateToVerify[], unresolved: UnresolvedCandidateInfo[] }> {
    const candidates: CandidateToVerify[] = []
    const unresolved: UnresolvedCandidateInfo[] = []
    const codeInfo = file.codeInfo
    const sourceIndex = file.sourceIndex
    const ownedScopes = file.ownedScopes
    const fileKey = file.key

    const targetExpectedKey = isStaticMethodTarget(target)
        ? target.canonicalClassDefKey
        : target.canonicalDefKey

    const targetPackage = target.packageName
    const targetQualifiedClassOrFunc = isStaticMethodTarget(target)
        ? target.qualifiedClassName
        : target.qualifiedName

    /**
     * Evaluates a dotted reference `prefixComponents` against `expectedQualifiedName`
     * considering direct matching, active scope imports, and scope import ambiguity.
     */
    const matchesExternalSubclassPrefix = (
        prefixNames: readonly string[],
        ctx: ScopedVisitContext,
        sitePosition: Position,
        extDesc: ExternalStaticMatchClassDescriptor
    ): boolean => {
        if (prefixNames.length === 0 || prefixNames[prefixNames.length - 1] !== extDesc.className) {
            return false
        }
        const activeImports = ctx.importTable.getActiveImportsAt(sitePosition)
        const expanded = buildImportExpandedExpressions(prefixNames, activeImports)
        if (expanded.includes(extDesc.qualifiedClassName)) {
            return true
        }
        return activeImports.isAmbiguous && isSuffixOfQualifiedName(prefixNames, extDesc.qualifiedClassName)
    }

    const evaluateQualifiedPrefixFor = (
        prefixComponents: readonly NamedRange[],
        matchRange: Range,
        ctx: ScopedVisitContext,
        sitePos: Position,
        expectedQualifiedName: string,
        expectedTargetKey: string,
        isSameFileClassSelf: boolean,
        isSameFilePrimaryFuncSelf: boolean,
        extraAmbiguousReason?: string,
        includeMatchWhenAmbiguous = true
    ): void => {
        const names = prefixComponents.map(c => c.name)
        const rawExpr = names.join('.')
        const activeImports = ctx.importTable.getActiveImportsAt(sitePos)

        // Direct same-file recursion or non-packaged class self-reference
        if (isSameFilePrimaryFuncSelf || isSameFileClassSelf) {
            candidates.push({
                uri: codeInfo.uri,
                range: matchRange,
                scopeKey: ctx.scopeKey,
                rawExpression: rawExpr,
                resolveExpressions: [rawExpr],
                expectedTargetKey,
                directSameFileMatch: true,
                includeMatchWhenAmbiguous,
                ambiguousReason: extraAmbiguousReason
            })
            return
        }

        const resolveExprs: string[] = []
        let structurallyPlausible = false
        const exactImp = activeImports.exactByAlias.get(names[0])

        if (exactImp != null) {
            // An exact import for `names[0]` shadows both wildcards and direct/on-path names
            // in MATLAB (failed exact imports never fall back to unrelated on-path symbols).
            const suffix = names.length > 1 ? `.${names.slice(1).join('.')}` : ''
            const expanded = `${exactImp}${suffix}`
            if (expanded === expectedQualifiedName) {
                structurallyPlausible = true
                resolveExprs.push(expanded)
            } else if (
                activeImports.isAmbiguous &&
                (rawExpr === expectedQualifiedName || isSuffixOfQualifiedName(names, expectedQualifiedName))
            ) {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        } else if (rawExpr === expectedQualifiedName) {
            // 1. Exact qualified match (including top-level single-component when targetPackage === '')
            structurallyPlausible = true
            // Note: an active wildcard import may shadow an unqualified top-level name,
            // while a missing wildcard falls back to the direct expression.
            for (const wc of activeImports.wildcardPrefixes) {
                const wcExpr = `${wc}.${rawExpr}`
                if (!resolveExprs.includes(wcExpr)) {
                    resolveExprs.push(wcExpr)
                }
            }
            if (!resolveExprs.includes(rawExpr)) {
                resolveExprs.push(rawExpr)
            }
        } else if (isSuffixOfQualifiedName(names, expectedQualifiedName)) {
            // 2. Shorter suffix (e.g. bare `fn` or `internal.validate`) — ONLY plausible via imports!
            //    (MATLAB does NOT permit unqualified same-package calls without `import`.)
            for (const wc of activeImports.wildcardPrefixes) {
                if (isWildcardPlausibleForTarget(wc, names, expectedQualifiedName)) {
                    structurallyPlausible = true
                    const expanded = `${wc}.${rawExpr}`
                    if (!resolveExprs.includes(expanded)) {
                        resolveExprs.push(expanded)
                    }
                }
            }

            if (!structurallyPlausible && activeImports.isAmbiguous) {
                // Conservative import gate: conditional/functional/nested import in scope
                // could have imported this suffix -> record unresolved candidate (downgrade to partial)!
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        }

        if (!structurallyPlausible) {
            return
        }

        const combinedAmbiguity = extraAmbiguousReason ??
            (activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined)

        candidates.push({
            uri: codeInfo.uri,
            range: matchRange,
            scopeKey: ctx.scopeKey,
            rawExpression: rawExpr,
            resolveExpressions: resolveExprs,
            expectedTargetKey,
            directSameFileMatch: false,
            includeMatchWhenAmbiguous,
            ambiguousReason: combinedAmbiguity
        })
    }

    const evaluateClassOrFuncPrefix = (
        prefixComponents: readonly NamedRange[],
        matchRange: Range,
        ctx: ScopedVisitContext,
        sitePos: Position,
        isSameFileClassSelf: boolean,
        isSameFilePrimaryFuncSelf: boolean,
        extraAmbiguousReason?: string,
        includeMatchWhenAmbiguous = true
    ): void => {
        evaluateQualifiedPrefixFor(
            prefixComponents,
            matchRange,
            ctx,
            sitePos,
            targetQualifiedClassOrFunc,
            targetExpectedKey,
            isSameFileClassSelf,
            isSameFilePrimaryFuncSelf,
            extraAmbiguousReason,
            includeMatchWhenAmbiguous
        )
    }

    const isSameClassAggregate = belongsToClass(file, targetExpectedKey)

    // ------------------------------------------------------------------------
    // Pass 1: Scan `codeInfo.classReferences` + Dot-Member Recovery
    // ------------------------------------------------------------------------
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const ctx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
            const prefixComponents = sourceIndex != null
                ? splitClassRefComponents(sourceIndex, classRef)
                : [classRef]
            const lastPrefixComp = prefixComponents[prefixComponents.length - 1]
            const recovered = sourceIndex != null
                ? recoverClassRefMember(sourceIndex, classRef)
                : {
                        classRef,
                        trailingComponents: [],
                        isFunctionHandle: false,
                        hasChainedAccessAfterCallOrIndex: false,
                        hasDynamicMemberAccess: false,
                        parseAmbiguous: false
                    }

            if (target.kind === 'class') {
                const isSameFileClassSelf =
                    isSameClassAggregate &&
                    targetPackage.length === 0 &&
                    prefixComponents.length === 1 &&
                    lastPrefixComp.name === target.name
                if (lastPrefixComp.name === target.name) {
                    evaluateClassOrFuncPrefix(
                        prefixComponents,
                        lastPrefixComp.range,
                        ctx,
                        classRef.range.start,
                        isSameFileClassSelf,
                        false
                    )
                }
            } else if (isStaticMethodTarget(target)) {
                for (const clsDesc of staticMatchClasses) {
                    if (lastPrefixComp.name !== clsDesc.className) {
                        continue
                    }
                    const isSelfForCls =
                        belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                        clsDesc.packageName.length === 0 &&
                        prefixComponents.length === 1

                    if (recovered.trailingComponents.length >= 1) {
                        const memberComp = recovered.trailingComponents[0]
                        if (memberComp.name === target.memberName) {
                            const ambiguousReason = (
                                recovered.trailingComponents.length > 1 ||
                                recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                            )
                                ? `Chained or ambiguous member access after "${classRef.name}.${memberComp.name}".`
                                : undefined

                            evaluateQualifiedPrefixFor(
                                prefixComponents,
                                memberComp.range,
                                ctx,
                                classRef.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                ambiguousReason,
                                true
                            )
                        }
                    } else if (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous) {
                        evaluateQualifiedPrefixFor(
                            prefixComponents,
                            classRef.range,
                            ctx,
                            classRef.range.start,
                            clsDesc.qualifiedClassName,
                            clsDesc.canonicalClassDefKey,
                            isSelfForCls,
                            false,
                            `Dynamic or unparseable member access on "${classRef.name}".`,
                            false
                        )
                    }
                }
                for (const extDesc of externalStaticMatchClasses) {
                    const prefixNames = prefixComponents.map(c => c.name)
                    if (!matchesExternalSubclassPrefix(prefixNames, ctx, classRef.range.start, extDesc)) {
                        continue
                    }
                    if (
                        (recovered.trailingComponents.length >= 1 && recovered.trailingComponents[0].name === target.memberName) ||
                        recovered.hasDynamicMemberAccess ||
                        recovered.parseAmbiguous
                    ) {
                        unresolved.push({
                            causeCode: 'inheritance',
                            uri: codeInfo.uri,
                            range: recovered.trailingComponents[0]?.range ?? classRef.range,
                            expression: `${classRef.name}.${recovered.trailingComponents[0]?.name ?? target.memberName}`,
                            reason: `Inherited static method call through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                        })
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 2: Scan every owned scope's `functionOrUnboundReferences` + Recovery
    // ------------------------------------------------------------------------
    // A bare public function can only match its own leading identifier.
    // Package names still need dotted recovery and import expansion.
    const bare = target.kind === 'public_function' && target.qualifiedName === target.name ? target.name : undefined
    for (const ctx of ownedScopes) {
        const references = ctx.scope.functionOrUnboundReferences
        const direct = bare != null ? references.get(bare) : undefined
        if (bare != null && direct == null) continue
        for (const refInfo of direct != null ? [direct] : references.values()) {
            for (const ref of refInfo.references) {
                const recovered = sourceIndex != null
                    ? recoverDottedChainAt(sourceIndex, ref.components)
                    : {
                            components: ref.components,
                            recoveredCount: 0,
                            isFunctionHandle: false,
                            hasChainedAccessAfterCallOrIndex: false,
                            hasDynamicMemberAccess: false,
                            parseAmbiguous: false
                        }

                const comps = recovered.components
                if (comps.length === 0) {
                    continue
                }
                if (comps.length === 1 && comps[0].name === 'import') {
                    continue
                }
                // Suppress false-positive workspace attribution when a resolved `run(...)` script
                // injected a variable shadowing this leading identifier after the `run` site (or caller -> script).
                if (isSuppressedByRunInjection(fileKey, ctx.scopeKey, comps[0].name, ref.range.start, runSuppression)) {
                    continue
                }

                if (target.kind === 'public_function') {
                    // Check if any component matches `target.name` at the terminal position
                    const lastIdx = comps.length - 1
                    if (comps[lastIdx].name !== target.name) {
                        continue
                    }

                    if (comps.length === 1) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const isSameFileSelf = fileKey === target.canonicalDefKey
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[0].range,
                            ctx,
                            ref.range.start,
                            false,
                            isSameFileSelf,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps[0].name}".` : undefined,
                            true
                        )
                    } else {
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[lastIdx].range,
                            ctx,
                            ref.range.start,
                            false,
                            false,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps.map(c => c.name).join('.')}".` : undefined,
                            true
                        )
                    }
                } else if (target.kind === 'class') {
                    // Match ANY prefix `comps[0..k]` where `comps[k].name === target.name`
                    // (e.g. `Calculator()`, `Calculator.power()`, `aa.internal.validate.finiteRealScalar()`)
                    for (let k = 0; k < comps.length; k++) {
                        if (comps[k].name !== target.name) {
                            continue
                        }
                        if (k === 0 && comps.length === 1 && isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const prefix = comps.slice(0, k + 1)
                        const isSameFileClassSelf =
                            isSameClassAggregate &&
                            targetPackage.length === 0 &&
                            k === 0
                        evaluateClassOrFuncPrefix(
                            prefix,
                            comps[k].range,
                            ctx,
                            ref.range.start,
                            isSameFileClassSelf,
                            false
                        )
                    }
                } else {
                    // Target is `static_method` or `private_static_method` (including inherited subclasses!)
                    // Case A: Class-qualified call `...ClassName.memberName` (or `...SubClass.memberName`)
                    let matchedQualified = false
                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== target.memberName) {
                            continue
                        }
                        for (const clsDesc of staticMatchClasses) {
                            if (comps[k - 1].name !== clsDesc.className) {
                                continue
                            }
                            matchedQualified = true
                            const classPrefix = comps.slice(0, k)
                            const isSelfForCls =
                                belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                                clsDesc.packageName.length === 0 &&
                                classPrefix.length === 1

                            const ambiguousReason = (
                                k < comps.length - 1 ||
                                recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                            )
                                ? `Chained or ambiguous member access after "${comps.slice(0, k + 1).map(c => c.name).join('.')}".`
                                : undefined

                            evaluateQualifiedPrefixFor(
                                classPrefix,
                                comps[k].range,
                                ctx,
                                ref.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                ambiguousReason,
                                true
                            )
                        }
                        const extPrefixNames = comps.slice(0, k).map(c => c.name)
                        for (const extDesc of externalStaticMatchClasses) {
                            if (!matchesExternalSubclassPrefix(extPrefixNames, ctx, ref.range.start, extDesc)) {
                                continue
                            }
                            matchedQualified = true
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: comps[k].range,
                                expression: comps.slice(0, k + 1).map(c => c.name).join('.'),
                                reason: `Inherited static method call through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }

                    // Case B: Dynamic or malformed member access directly on target class or inheriting subclass
                    if (!matchedQualified && (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous)) {
                        const lastComp = comps[comps.length - 1]
                        for (const clsDesc of staticMatchClasses) {
                            if (lastComp.name !== clsDesc.className) {
                                continue
                            }
                            const isSelfForCls =
                                belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                                clsDesc.packageName.length === 0 &&
                                comps.length === 1
                            evaluateQualifiedPrefixFor(
                                comps,
                                lastComp.range,
                                ctx,
                                ref.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                `Dynamic or unparseable member access on "${comps.map(c => c.name).join('.')}".`,
                                false
                            )
                        }
                        const extDynPrefixNames = comps.map(c => c.name)
                        for (const extDesc of externalStaticMatchClasses) {
                            if (!matchesExternalSubclassPrefix(extDynPrefixNames, ctx, ref.range.start, extDesc)) {
                                continue
                            }
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: lastComp.range,
                                expression: comps.map(c => c.name).join('.'),
                                reason: `Dynamic or unparseable static access through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }

                    // Case C: Bare imported static method call (`import pkg.Class.member` / `import pkg.Sub.member` / wildcard)
                    if (!matchedQualified && comps.length === 1 && comps[0].name === target.memberName) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalClassDefKey, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const activeImports = ctx.importTable.getActiveImportsAt(ref.range.start)
                        const exactImp = activeImports.exactByAlias.get(target.memberName)
                        let matchedAnyClass = false
                        for (const clsDesc of staticMatchClasses) {
                            const fullStaticQualified = `${clsDesc.qualifiedClassName}.${target.memberName}`
                            const exactMatches = exactImp === fullStaticQualified
                            const wildcardMatches = exactImp == null && activeImports.wildcardPrefixes.includes(clsDesc.qualifiedClassName)
                            if (exactMatches || wildcardMatches) {
                                matchedAnyClass = true
                                candidates.push({
                                    uri: codeInfo.uri,
                                    range: comps[0].range,
                                    scopeKey: ctx.scopeKey,
                                    rawExpression: clsDesc.qualifiedClassName,
                                    resolveExpressions: [clsDesc.qualifiedClassName],
                                    expectedTargetKey: clsDesc.canonicalClassDefKey,
                                    directSameFileMatch: false,
                                    includeMatchWhenAmbiguous: true,
                                    ambiguousReason: activeImports.isAmbiguous
                                        ? activeImports.ambiguityReasons.join(' ')
                                        : (recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous
                                                ? `Ambiguous access after imported static method "${target.memberName}".`
                                                : undefined)
                                })
                            }
                        }
                        for (const extDesc of externalStaticMatchClasses) {
                            const fullExtStatic = `${extDesc.qualifiedClassName}.${target.memberName}`
                            if (exactImp === fullExtStatic || (exactImp == null && activeImports.wildcardPrefixes.includes(extDesc.qualifiedClassName))) {
                                matchedAnyClass = true
                                unresolved.push({
                                    causeCode: 'inheritance',
                                    uri: codeInfo.uri,
                                    range: comps[0].range,
                                    expression: comps[0].name,
                                    reason: `Imported inherited static method call via external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                                })
                            }
                        }
                        if (!matchedAnyClass && activeImports.isAmbiguous) {
                            unresolved.push({
                                causeCode: 'ambiguous_reference',
                                uri: codeInfo.uri,
                                range: comps[0].range,
                                expression: comps[0].name,
                                reason: activeImports.ambiguityReasons.join(' ')
                            })
                        }
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 3: Physical `import` Statements (deduplicated by uri+statementId+range)
    // ------------------------------------------------------------------------
    const seenPhysicalImportKeys = new Set<string>()
    const seenAmbiguousImportPos = new Set<string>()
    for (const ctx of ownedScopes) {
        // Non-literal/malformed/conditional `import` AND `clear import` in any function or script
        // violate MATLAB's static import model -> unconditionally partial for workspace targets.
        if (target.kind !== 'private_static_method') {
            for (const ev of ctx.importTable.events) {
                if (
                    ev.kind === 'ambiguous' &&
                    ev.isInherited !== true
                ) {
                    const posKey = `${ev.position.line}:${ev.position.character}:${ev.reason}`
                    if (file.verifiedClears.has(posKey)) continue
                    if (!seenAmbiguousImportPos.has(posKey)) {
                        seenAmbiguousImportPos.add(posKey)
                        unresolved.push({
                            causeCode: ev.specialForm === 'conditional_import' ? 'conditional_import' : 'ambiguous_reference',
                            uri: codeInfo.uri,
                            range: Range.create(ev.position, ev.position),
                            expression: ev.expression ?? (ev.specialForm === 'clear_import' ? 'clear import' : 'import'),
                            reason: ev.reason
                        })
                    }
                }
            }
        }

        const scopeImportSnapshot = ctx.importTable.getScopeImports()
        const scopeImportAmbiguity = scopeImportSnapshot.isAmbiguous
            ? scopeImportSnapshot.ambiguityReasons.join(' ')
            : undefined

        for (const item of ctx.importTable.getPhysicalImportItems()) {
            if (item.isInherited) {
                continue
            }
            const pushImportCandidate = (
                compRange: Range,
                resolveExpr: string,
                expectedKey: string,
                isDirectSelf: boolean
            ): void => {
                const dedupKey = `${fileKey}|${item.statementId}|${compRange.start.line}:${compRange.start.character}-${compRange.end.line}:${compRange.end.character}`
                if (seenPhysicalImportKeys.has(dedupKey)) {
                    return
                }
                seenPhysicalImportKeys.add(dedupKey)
                candidates.push({
                    uri: codeInfo.uri,
                    range: compRange,
                    scopeKey: ctx.scopeKey,
                    rawExpression: resolveExpr,
                    resolveExpressions: [resolveExpr],
                    expectedTargetKey: expectedKey,
                    directSameFileMatch: isDirectSelf,
                    includeMatchWhenAmbiguous: true,
                    ambiguousReason: scopeImportAmbiguity,
                    matchSource: 'import'
                })
            }

            if (target.kind === 'public_function') {
                if (item.kind === 'exact' && item.qualifiedName === target.qualifiedName && item.components.length > 0) {
                    const terminalComp = item.components[item.components.length - 1]
                    pushImportCandidate(terminalComp.range, target.qualifiedName, target.canonicalDefKey, false)
                }
            } else if (target.kind === 'class') {
                const classPartsLen = target.qualifiedName.split('.').length
                if (item.kind === 'exact') {
                    if (item.qualifiedName === target.qualifiedName && item.components.length >= classPartsLen) {
                        const clsComp = item.components[classPartsLen - 1]
                        pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                    } else if (
                        item.qualifiedName.startsWith(`${target.qualifiedName}.`) &&
                        item.components.length >= classPartsLen
                    ) {
                        const clsComp = item.components[classPartsLen - 1]
                        pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                    }
                } else if (item.kind === 'wildcard' && item.prefix === target.qualifiedName && item.components.length >= classPartsLen) {
                    const clsComp = item.components[classPartsLen - 1]
                    pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                }
            } else {
                // `static_method` or `private_static_method` (including inherited subclasses)
                if (item.kind === 'exact' && item.components.length > 0) {
                    for (const clsDesc of staticMatchClasses) {
                        if (item.qualifiedName === `${clsDesc.qualifiedClassName}.${target.memberName}`) {
                            const memberComp = item.components[item.components.length - 1]
                            const isSelfForCls = belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0
                            pushImportCandidate(memberComp.range, clsDesc.qualifiedClassName, clsDesc.canonicalClassDefKey, isSelfForCls)
                        }
                    }
                    for (const extDesc of externalStaticMatchClasses) {
                        if (item.qualifiedName === `${extDesc.qualifiedClassName}.${target.memberName}`) {
                            const memberComp = item.components[item.components.length - 1]
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: memberComp.range,
                                expression: item.qualifiedName,
                                reason: `Exact import of inherited static method through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 4: Meta-Class & Metadata References (for `class` targets)
    // ------------------------------------------------------------------------
    if (target.kind === 'class' && sourceIndex != null) {
        const metaAnalysis = analyzeFileMetaClassReferences(codeInfo, sourceIndex, ownedScopes)
        for (const metaRef of metaAnalysis.references) {
            if (metaRef.qualifiedName === target.qualifiedName && metaRef.components.length > 0) {
                const terminalComp = metaRef.components[metaRef.components.length - 1]
                const isSelf = isSameClassAggregate && target.packageName.length === 0
                candidates.push({
                    uri: codeInfo.uri,
                    range: terminalComp.range,
                    scopeKey: 'meta',
                    rawExpression: metaRef.qualifiedName,
                    resolveExpressions: [metaRef.qualifiedName],
                    expectedTargetKey: target.canonicalDefKey,
                    directSameFileMatch: isSelf,
                    includeMatchWhenAmbiguous: true,
                    matchSource: 'metaclass'
                })
            }
        }
        for (const amb of metaAnalysis.ambiguous) {
            unresolved.push({
                causeCode: 'ambiguous_reference',
                uri: codeInfo.uri,
                range: amb.range,
                expression: amb.expression,
                reason: amb.reason
            })
        }
    }

    // ------------------------------------------------------------------------
    // Static-Method Variable-Receiver & Chained/Dynamic Receiver Checks
    // (`v.memberName`, `obj.(m)()`, `objs(1).memberName()`, `getObj().memberName()`)
    // ------------------------------------------------------------------------
    if (isStaticMethodTarget(target)) {
        const typedProps = sourceIndex != null
            ? parseTypedProperties(sourceIndex, codeInfo.associatedClassInfo)
            : new Map<string, string>()
        const seenReceiverUnresolved = new Set<string>()
        const pushReceiverUnresolved = (range: Range, expression: string, reason: string, fullExprStart?: Position): void => {
            const k = `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${expression}`
            if (seenReceiverUnresolved.has(k)) {
                return
            }
            // Avoid double-reporting a dynamic/chained expression already flagged by Pass 1/2 on the same line
            if (
                fullExprStart != null &&
                (
                    unresolved.some(existing =>
                        existing.range.start.line === fullExprStart.line &&
                        existing.range.start.character >= fullExprStart.character &&
                        existing.range.start.character <= range.end.character
                    ) ||
                    candidates.some(existing =>
                        existing.ambiguousReason != null &&
                        existing.range.start.line === fullExprStart.line &&
                        existing.range.start.character >= fullExprStart.character &&
                        existing.range.start.character <= range.end.character
                    )
                )
            ) {
                return
            }
            seenReceiverUnresolved.add(k)
            unresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: codeInfo.uri,
                range,
                expression,
                reason
            })
        }

        const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
        const classdefUri = assocClassdef?.parentScope.codeInfo.uri ?? file.uri
        const isPropertyTypeProvablyIncompatible = async (propName: string): Promise<boolean> => {
            const propType = typedProps.get(propName)
            if (propType == null || receiverResolutionDeps == null) {
                return false
            }
            // Classdef property types resolve in the classdef file's scope (no method imports);
            // check workspace/external/private class resolution BEFORE builtin primitive fallback.
            const resolved = await resolveClassByName(propType, classdefUri, undefined, receiverResolutionDeps)
            if (resolved.kind === 'workspace_class') {
                return isWorkspaceClassKeyProvablyIncompatible(
                    resolved.canonicalKey,
                    target.canonicalClassDefKey,
                    staticInheritance?.hierarchy ?? null,
                    staticInheritance?.inheritingSubclassKeys ?? new Set()
                )
            }
            if (resolved.kind === 'primitive_type') {
                return isPrimitiveTypeProvablyIncompatible(
                    resolved.qualifiedName,
                    target.canonicalClassDefKey,
                    target.qualifiedClassName,
                    staticInheritance?.hierarchy ?? null,
                    staticInheritance?.inheritingSubclassKeys ?? new Set()
                )
            }
            return false
        }

        for (const ctx of ownedScopes) {
            const rawSelfVar = ctx.scope instanceof MatlabFunctionScopeInfo &&
                assocClassdef != null &&
                ctx.scope.parentScope === assocClassdef
                ? getDirectPresumedClassInstanceName(ctx.scope)
                : null
            const guaranteedSelfVar = rawSelfVar != null &&
                ctx.scope instanceof MatlabFunctionScopeInfo &&
                sourceIndex != null &&
                rawSelfVar !== 'varargin' &&
                isUnmodifiedInstanceReceiver(ctx.scope, rawSelfVar, sourceIndex) &&
                !hasScopeDynamicTaint(ctx.scope)
                ? rawSelfVar
                : null

            const isRootVarProvablyIncompatible = async (rootVarName: string): Promise<boolean> => {
                if (receiverResolutionDeps == null || sourceIndex == null) {
                    return false
                }
                const resolvedRecv = await resolveStaticReceiverClass(
                    rootVarName,
                    ctx,
                    codeInfo,
                    file.uri,
                    sourceIndex,
                    ownedScopes,
                    receiverResolutionDeps
                )
                if (resolvedRecv.kind === 'primitive_type') {
                    return isPrimitiveTypeProvablyIncompatible(
                        resolvedRecv.qualifiedName,
                        target.canonicalClassDefKey,
                        target.qualifiedClassName,
                        staticInheritance?.hierarchy ?? null,
                        staticInheritance?.inheritingSubclassKeys ?? new Set()
                    )
                }
                if (resolvedRecv.kind === 'workspace_class') {
                    return isWorkspaceClassKeyProvablyIncompatible(
                        resolvedRecv.canonicalKey,
                        target.canonicalClassDefKey,
                        staticInheritance?.hierarchy ?? null,
                        staticInheritance?.inheritingSubclassKeys ?? new Set()
                    )
                }
                return false
            }

            for (const varInfo of ctx.scope.variables.values()) {
                for (const varRef of varInfo.references) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, varRef.components)
                        : {
                                components: varRef.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }
                    const rootVarName = comps[0].name
                    const rootPos = comps[0].range.start
                    const rootVarTainted = isVarTaintedByRunOrEvalAt(fileKey, ctx.scopeKey, rootVarName, rootPos, runSuppression)

                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== target.memberName) {
                            continue
                        }
                        // Skip ONLY if receiver has a provably incompatible static type AND was not tainted by an earlier run/eval
                        let skipIncompatible = false
                        if (!rootVarTainted) {
                            if (k === 1) {
                                skipIncompatible = await isRootVarProvablyIncompatible(rootVarName)
                            } else if (k === 2 && guaranteedSelfVar != null && rootVarName === guaranteedSelfVar) {
                                skipIncompatible = await isPropertyTypeProvablyIncompatible(comps[1].name)
                            }
                        }

                        if (!skipIncompatible) {
                            pushReceiverUnresolved(
                                comps[k].range,
                                comps.slice(0, k + 1).map(c => c.name).join('.'),
                                rootVarTainted
                                    ? `Run-tainted receiver access could invoke static method ${target.qualifiedClassName}.${target.memberName} via an instance.`
                                    : `Untyped receiver access could invoke static method ${target.qualifiedClassName}.${target.memberName} via an instance.`
                            )
                        }
                    }

                    // Dynamic (`obj.(m)()`), indexed (`objs(1).baseStatic()`), chained, or ambiguous receiver access
                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            let skipIncompatible = false
                            if (!rootVarTainted && !recovered.parseAmbiguous && inspected.kind !== 'no_match' && inspected.kind !== 'ambiguous' && !inspected.sawCallOrBrace) {
                                if (comps.length === 1) {
                                    skipIncompatible = await isRootVarProvablyIncompatible(rootVarName)
                                } else if (comps.length === 2 && guaranteedSelfVar != null && rootVarName === guaranteedSelfVar) {
                                    skipIncompatible = await isPropertyTypeProvablyIncompatible(comps[1].name)
                                }
                            }
                            if (
                                !skipIncompatible &&
                                !recovered.parseAmbiguous &&
                                inspected.kind === 'dynamic' &&
                                staticInheritance?.hasCustomIndexingOverload !== true
                            ) {
                                // Rule 1: `obj.(expr) = rhs` is always field/property assignment, never a static method call.
                                // Rule 2: A zero-output static method (`function m(...)`) unconditionally throws
                                // `MATLAB:TooManyOutputs` in any value-producing expression (`x = s.(k)`, `f(s.(k))`, `s.(k).p`).
                                if (
                                    isDirectDynamicLhsAssignment(sourceIndex, exprEnd) ||
                                    (staticInheritance?.requiresInput === true &&
                                        !/^\((?!\s*:\s*\))/.test(sourceIndex.text.slice(skipForwardWsAndContinuations(sourceIndex.text, exprEnd)))) ||
                                    (
                                        staticInheritance?.targetHasZeroDeclaredOutputs === true &&
                                        isProvablyValueProducingExpression(sourceIndex, exprStart, exprEnd)
                                    )
                                ) {
                                    skipIncompatible = true
                                }
                            }
                            if (!skipIncompatible) {
                                const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                                    ? inspected.memberRange
                                    : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                                const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                                pushReceiverUnresolved(
                                    exprRange,
                                    exprText,
                                    `Dynamic, indexed, chained, or ambiguous receiver access "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                                    comps[0].range.start
                                )
                            }
                        }
                    }
                }
            }

            // Also inspect chained/dynamic calls on function call results (e.g. `getObj().baseStatic()`, `getObj().(m)()`)
            if (sourceIndex != null) {
                for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
                    for (const ref of refInfo.references) {
                        const recovered = recoverDottedChainAt(sourceIndex, ref.components)
                        if (
                            recovered.components.length === 0 ||
                            (!recovered.hasDynamicMemberAccess && !recovered.hasChainedAccessAfterCallOrIndex && !recovered.parseAmbiguous)
                        ) {
                            continue
                        }
                        const tailEndOffset = sourceIndex.positionToOffset(recovered.components[recovered.components.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(recovered.components[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                                ? inspected.memberRange
                                : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                            const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                            pushReceiverUnresolved(
                                exprRange,
                                exprText,
                                `Dynamic or chained call-result access "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                                recovered.components[0].range.start
                            )
                        }
                    }
                }
            }
        }

        // Also inspect chained/dynamic calls on class expressions (e.g. `Factory.make().baseStatic()`, `Factory.(m)()`)
        if (sourceIndex != null) {
            for (const classRefInfo of codeInfo.classReferences.values()) {
                for (const classRef of classRefInfo.references) {
                    const split = splitClassRefComponents(sourceIndex, classRef)
                    const recovered = recoverDottedChainAt(sourceIndex, split)
                    if (
                        recovered.components.length === 0 ||
                        (!recovered.hasDynamicMemberAccess && !recovered.hasChainedAccessAfterCallOrIndex && !recovered.parseAmbiguous)
                    ) {
                        continue
                    }
                    const tailEndOffset = sourceIndex.positionToOffset(recovered.components[recovered.components.length - 1].range.end)
                    const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                    if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                        const exprStart = sourceIndex.positionToOffset(recovered.components[0].range.start)
                        const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                        const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                            ? inspected.memberRange
                            : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                        const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                        pushReceiverUnresolved(
                            exprRange,
                            exprText,
                            `Dynamic or chained class expression "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                            recovered.components[0].range.start
                        )
                    }
                }
            }
        }
    }

    return { candidates, unresolved }
}

/**
 * Computes the EXACT set of leading identifiers that can initiate a reference to `target`
 * inside a scope with `activeImports` (so unrelated middle package segments such as `scenario`
 * in `aa.scenario.compile` do NOT cause false collisions when `aa.*` is not imported).
 */
export function collectTargetLeadingNamesForScope (
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor | TestMethodTargetDescriptor,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    activeImports: ActiveImportsSnapshot
): Set<string> {
    const names = new Set<string>()
    const qualifiedCandidates: string[] = []
    if (target.kind === 'public_function' || target.kind === 'class') {
        qualifiedCandidates.push(target.qualifiedName)
    } else if (target.kind === 'test_method') {
        qualifiedCandidates.push(target.qualifiedClassName)
        qualifiedCandidates.push(target.name)
    } else {
        for (const cls of staticMatchClasses) {
            qualifiedCandidates.push(cls.qualifiedClassName)
            qualifiedCandidates.push(`${cls.qualifiedClassName}.${target.memberName}`)
        }
    }

    for (const qual of qualifiedCandidates) {
        const parts = qual.split('.').filter(p => p.length > 0)
        if (parts.length === 0) {
            continue
        }
        // Always include the top-level leading identifier (`aa` for `aa.scenario.compile`, `foo` for `foo`)
        names.add(parts[0])

        if (activeImports.isAmbiguous) {
            // Ambiguous imports could expose any suffix segment
            for (const p of parts) {
                names.add(p)
            }
            continue
        }

        for (const [alias, exactQualified] of activeImports.exactByAlias.entries()) {
            if (qual === exactQualified || qual.startsWith(`${exactQualified}.`)) {
                names.add(alias)
            }
        }

        for (const wc of activeImports.wildcardPrefixes) {
            if (qual.startsWith(`${wc}.`)) {
                const rem = qual.slice(wc.length + 1)
                const firstRem = rem.split('.')[0]
                if (firstRem.length > 0) {
                    names.add(firstRem)
                }
            }
        }
    }
    return names
}

export function buildStringDispatchCandidates (
    call: FileDynamicDispatchAnalysis['stringDispatchCalls'][number],
    file: PreparedFile,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    externalStaticMatchClasses: readonly ExternalStaticMatchClassDescriptor[],
    candidates: CandidateToVerify[],
    unresolved: UnresolvedCandidateInfo[]
): void {
    const fileUri = file.uri
    if (call.isUnresolved) {
        unresolved.push({
            causeCode: 'dynamic_dispatch',
            uri: fileUri,
            range: call.range,
            expression: call.expression,
            reason: call.unresolvedReason ?? `Dynamic ${call.kind} dispatch cannot be statically resolved.`
        })
        return
    }

    const activeImports = call.importTable.getScopeImports()
    const useImports = call.kind === 'feval' || call.kind === 'str2func'

    for (const litTarget of call.literalTargets) {
        const comps = litTarget.components
        if (comps.length === 0) {
            continue
        }
        // Only an exact import can replace the last component of a single-name call.
        if (target.kind === 'public_function' && comps[comps.length - 1].name !== target.name &&
            !(useImports && comps.length === 1 && activeImports.exactByAlias.has(comps[0].name))) continue
        const names = comps.map(c => c.name)
        const rawExpr = names.join('.')
        const candidateExprs = useImports
            ? buildImportExpandedExpressions(names, activeImports)
            : [rawExpr]

        if (target.kind === 'public_function') {
            if (candidateExprs.includes(target.qualifiedName)) {
                candidates.push({
                    uri: fileUri,
                    range: comps[comps.length - 1].range,
                    scopeKey: call.scopeKey,
                    rawExpression: call.expression,
                    resolveExpressions: [target.qualifiedName],
                    expectedTargetKey: target.canonicalDefKey,
                    directSameFileMatch: file.key === target.canonicalDefKey && target.packageName.length === 0 && names.length === 1,
                    includeMatchWhenAmbiguous: true,
                    ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                    matchSource: 'string_dispatch'
                })
            } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, target.qualifiedName)) {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: fileUri,
                    range: litTarget.fullRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
            }
        } else if (target.kind === 'class') {
            // Direct class name (`feval('MyClass')`, `runtests('TestFoo')`, `runtests('TestFoo/testBar')`, `str2func('MyClass.staticFn')`)
            for (let k = 0; k < comps.length; k++) {
                if (comps[k].name !== target.name) {
                    continue
                }
                const prefixNames = names.slice(0, k + 1)
                const prefixExprs = useImports
                    ? buildImportExpandedExpressions(prefixNames, activeImports)
                    : [prefixNames.join('.')]
                if (prefixExprs.includes(target.qualifiedName)) {
                    candidates.push({
                        uri: fileUri,
                        range: comps[k].range,
                        scopeKey: call.scopeKey,
                        rawExpression: call.expression,
                        resolveExpressions: [target.qualifiedName],
                        expectedTargetKey: target.canonicalDefKey,
                        directSameFileMatch: belongsToClass(file, target.canonicalDefKey) && target.packageName.length === 0 && prefixNames.length === 1,
                        includeMatchWhenAmbiguous: true,
                        ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                        matchSource: 'string_dispatch'
                    })
                } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(prefixNames, target.qualifiedName)) {
                    unresolved.push({
                        causeCode: 'ambiguous_reference',
                        uri: fileUri,
                        range: comps[k].range,
                        expression: prefixNames.join('.'),
                        reason: activeImports.ambiguityReasons.join(' ')
                    })
                }
            }
        } else {
            // Static method (`feval('pkg.Class.staticFn')`, `str2func('Sub.staticFn')`, `import pkg.Class.staticFn; feval('staticFn')`, `runtests('Class/staticFn')`)
            for (const clsDesc of staticMatchClasses) {
                const fullStatic = `${clsDesc.qualifiedClassName}.${target.memberName}`
                if (call.kind === 'runtests' && litTarget.testMethodName === target.memberName && litTarget.testMethodRange != null) {
                    if (rawExpr === clsDesc.qualifiedClassName) {
                        candidates.push({
                            uri: fileUri,
                            range: litTarget.testMethodRange,
                            scopeKey: call.scopeKey,
                            rawExpression: call.expression,
                            resolveExpressions: [clsDesc.qualifiedClassName],
                            expectedTargetKey: clsDesc.canonicalClassDefKey,
                            directSameFileMatch: belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0,
                            includeMatchWhenAmbiguous: true,
                            matchSource: 'string_dispatch'
                        })
                    }
                    continue
                }
                if (names[names.length - 1] !== target.memberName) {
                    continue
                }
                if (candidateExprs.includes(fullStatic)) {
                    candidates.push({
                        uri: fileUri,
                        range: comps[comps.length - 1].range,
                        scopeKey: call.scopeKey,
                        rawExpression: call.expression,
                        resolveExpressions: [clsDesc.qualifiedClassName],
                        expectedTargetKey: clsDesc.canonicalClassDefKey,
                        directSameFileMatch: belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0 && names.length === 2,
                        includeMatchWhenAmbiguous: true,
                        ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                        matchSource: 'string_dispatch'
                    })
                } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, fullStatic)) {
                    unresolved.push({
                        causeCode: 'ambiguous_reference',
                        uri: fileUri,
                        range: litTarget.fullRange,
                        expression: rawExpr,
                        reason: activeImports.ambiguityReasons.join(' ')
                    })
                }
            }
            // External inheriting subclasses: emit fail-closed unresolved candidates for string dispatch
            for (const extDesc of externalStaticMatchClasses) {
                const fullExtStatic = `${extDesc.qualifiedClassName}.${target.memberName}`
                if (call.kind === 'runtests' && litTarget.testMethodName === target.memberName && litTarget.testMethodRange != null) {
                    if (rawExpr === extDesc.qualifiedClassName) {
                        unresolved.push({
                            causeCode: 'inheritance',
                            uri: fileUri,
                            range: litTarget.testMethodRange,
                            expression: call.expression,
                            reason: `String dispatch via external subclass "${extDesc.qualifiedClassName}" inherits static method "${target.qualifiedClassName}.${target.memberName}" and cannot be automatically verified/rewritten.`
                        })
                    }
                    continue
                }
                if (names[names.length - 1] !== target.memberName) {
                    continue
                }
                if (
                    candidateExprs.includes(fullExtStatic) ||
                    (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, fullExtStatic))
                ) {
                    unresolved.push({
                        causeCode: 'inheritance',
                        uri: fileUri,
                        range: litTarget.fullRange,
                        expression: call.expression,
                        reason: `String dispatch via external subclass "${extDesc.qualifiedClassName}" inherits static method "${target.qualifiedClassName}.${target.memberName}" and cannot be automatically verified/rewritten.`
                    })
                }
            }
        }
    }
}
