// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, Position, Range, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    FunctionParentScope,
    Identifier,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    ScopedNamedRange,
    TrackedFileInfoView
} from './FileInfoIndex'
import { referenceLocationKey, sortedReferenceLocations } from './ReferenceOccurrences'
import Indexer from './Indexer'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import { resolveExpressionFileOnly } from './ExpressionFileResolver'
import { canonicalFileKey, hasPrivateFolderSegment } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    classifyMethodAttributes,
    classifyMethodStrictlyPrivateStatus,
    classifyPropertyAttributes,
    collectOwnedScopes,
    findAnonymousLambdaParamAtPosition,
    findEnclosingScopeContext,
    functionScopeHasShadowingDeclaration,
    getDirectPresumedClassInstanceName,
    getScopeUri,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    ScopeImportTable,
    ScopedVisitContext,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import { testClass } from './ScopedExecution'
import { findLocalReferencesAndDefinitions, RequestType } from './SymbolSearchService'
import {
    SelectedDeclarationKind,
    TargetDescriptor,
    deriveClassDefFolder
} from './ReferenceTarget'
import type { TargetResolutionDependencies, UnresolvedCandidateInfo } from './ReferenceSearchTypes'
import {
    isUnmodifiedInstanceReceiver,
    hasTrailingAtOperator,
    hasDescendantNestedReferenceToVar,
    findLocalFunctionOrMethodBinding,
    buildImportExpandedExpressions,
    indexedPrivateFunction
} from './ReferenceBindings'

interface ExternalUsageProbe {
    readonly kind: 'external_usage'
    readonly expressionComponents: NamedRange[]
    readonly selectedComponentIndex: number
    readonly enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeImports: ScopeImportTable
    readonly sitePosition: Position
    readonly isFromClassReference: boolean
    readonly isAmbiguousSyntax: boolean
    readonly ambiguousImportReason?: string
}

type LocalTargetInspection = TargetDescriptor | ExternalUsageProbe

function collectClassDeclarations (classdefCodeInfo: MatlabCodeInfo, classInfo: MatlabClassInfo): Location[] {
    const declarations: Location[] = []
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return declarations
    }

    declarations.push(Location.create(classdefCodeInfo.uri, classdefInfo.declarationNameId.range))

    const className = classdefInfo.declarationNameId.name
    const ctorInfo = classInfo.functionScopes.get(className)
    if (ctorInfo?.isConstructor === true) {
        if (ctorInfo.prototypeDeclaration != null) {
            declarations.push(Location.create(
                ctorInfo.prototypeDeclaration.uri,
                ctorInfo.prototypeDeclaration.declarationNameId.range
            ))
        }
        if (ctorInfo.functionScopeInfo != null) {
            declarations.push(Location.create(
                getScopeUri(ctorInfo.functionScopeInfo),
                ctorInfo.functionScopeInfo.declarationNameId.range
            ))
        }
    }

    return sortedReferenceLocations(declarations)
}

function collectMethodDeclarations (methodInfo: MatlabFunctionInfo): Location[] {
    const declarations: Location[] = []
    if (methodInfo.prototypeDeclaration != null) {
        declarations.push(Location.create(
            methodInfo.prototypeDeclaration.uri,
            methodInfo.prototypeDeclaration.declarationNameId.range
        ))
    }
    if (methodInfo.functionScopeInfo != null) {
        declarations.push(Location.create(
            getScopeUri(methodInfo.functionScopeInfo),
            methodInfo.functionScopeInfo.declarationNameId.range
        ))
    }
    return sortedReferenceLocations(declarations)
}

function buildClassTarget (
    classdefCodeInfo: MatlabCodeInfo,
    classInfo: MatlabClassInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const declarations = collectClassDeclarations(classdefCodeInfo, classInfo)
    if (hasPrivateFolderSegment(classdefCodeInfo.uri)) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for classes inside private/ folders are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const name = classdefInfo.declarationNameId.name
    const packageName = classdefCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'class',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(classdefCodeInfo.uri),
        defUri: classdefCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations
    }
}

function buildPrimaryFunctionTarget (
    defCodeInfo: MatlabCodeInfo,
    fnScope: MatlabFunctionScopeInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    requestType: RequestType,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const declLoc = Location.create(defCodeInfo.uri, fnScope.declarationNameId.range)
    const privateHelper = hasPrivateFolderSegment(defCodeInfo.uri)
    if (privateHelper && requestType !== RequestType.References) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind,
            reason: 'Mutating functions inside private/ folders is not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    const name = fnScope.declarationNameId.name
    // A primary function inside +pkg/private is invoked by its bare name.
    // Its identity comes from the enclosing file, never the name alone.
    const packageName = privateHelper ? '' : defCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'public_function',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(defCodeInfo.uri),
        defUri: defCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations: [declLoc]
    }
}

/** A reverse edge starts at a declaration. Public functions need no file-local reference projection. */
export function inspectPrimaryDeclaration (
    codeInfo: MatlabCodeInfo,
    position: Position,
    requestType: RequestType
): TargetDescriptor | undefined {
    if (requestType !== RequestType.References || codeInfo.associatedClassInfo != null) return
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        const scope = fn.functionScopeInfo
        if (fn.isPublic && !fn.isMethod && scope != null && isPositionWithinRange(position, scope.declarationNameId.range)) {
            return buildPrimaryFunctionTarget(codeInfo, scope, 'primary_function', requestType)
        }
    }
}

function classifyMethodTarget (
    methodInfo: MatlabFunctionInfo,
    methodName: string,
    associatedClassInfo: MatlabClassInfo | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind,
    trackedView?: TrackedFileInfoView,
    requestType?: RequestType,
    allowTestMethod: boolean = false
): TargetDescriptor {
    const classdefInfo = associatedClassInfo?.classdefInfo
    if (associatedClassInfo == null || classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    if (methodInfo.isConstructor) {
        const ctorKind: SelectedDeclarationKind = selectedDeclarationKind === 'usage' ? 'usage' : 'constructor'
        return buildClassTarget(classdefCodeInfo, associatedClassInfo, ctorKind, localLocations, localDeclarations)
    }

    const declarations = collectMethodDeclarations(methodInfo)
    const canonicalClassDefKey = canonicalFileKey(classdefCodeInfo.uri)
    const classDefFolder = deriveClassDefFolder(classdefCodeInfo)

    // Determine whether the enclosing `methods (...)` block in classdef is strictly `Access = private`.
    // Unprototyped `@Class` supplementary files default to public access in MATLAB.
    let memberPosInClassdef: Position | null = null
    if (
        methodInfo.prototypeDeclaration != null &&
        canonicalFileKey(methodInfo.prototypeDeclaration.uri) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.prototypeDeclaration.declarationNameId.range.start
    } else if (
        methodInfo.functionScopeInfo != null &&
        canonicalFileKey(getScopeUri(methodInfo.functionScopeInfo)) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.functionScopeInfo.declarationNameId.range.start
    }

    const classdefEntry = trackedView != null
        ? trackedView.getEntry(classdefCodeInfo.uri)
        : fileInfoIndex.getEntry(classdefCodeInfo.uri)
    const classdefSourceIndex = SourceIndex.forEntry(classdefEntry, documentManager, trackedView)
    const strictlyPrivateStatus = memberPosInClassdef != null
        ? classifyMethodStrictlyPrivateStatus(classdefSourceIndex, classdefInfo, memberPosInClassdef)
        : false

    if (methodInfo.isStaticMethod) {
        if (hasPrivateFolderSegment(classdefCodeInfo.uri)) {
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind,
                reason: 'Cross-file references for static methods inside private/ folders are not supported.',
                localLocations: localLocations.length > 0 ? localLocations : declarations,
                localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
            }
        }

        const className = classdefInfo.declarationNameId.name
        const packageName = classdefCodeInfo.package
        const qualifiedClassName = packageName.length > 0 ? `${packageName}.${className}` : className

        if (strictlyPrivateStatus === true) {
            return {
                kind: 'private_static_method',
                symbolScope: 'class',
                selectedDeclarationKind,
                canonicalClassDefKey,
                classDefUri: classdefCodeInfo.uri,
                classDefFolder,
                className,
                packageName,
                qualifiedClassName,
                memberName: methodName,
                declarations
            }
        }

        // Public, protected, access-list (?Friend), or undetermined-access static methods
        // are workspace-scoped so subclass and friend-class callers across files are found.
        return {
            kind: 'static_method',
            symbolScope: 'workspace',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefUri: classdefCodeInfo.uri,
            className,
            packageName,
            qualifiedClassName,
            memberName: methodName,
            declarations
        }
    }

    // Non-static method: ONLY strictly `Access = private` (or empty access list `Access = {}`)
    // is class-scoped. Authoritative source attribute parsing takes precedence over computeCodeData
    // `isPublic` (R2026b emits `isPublic = 1` for `Access = {}`).
    if (strictlyPrivateStatus === true) {
        return {
            kind: 'local_class',
            symbolScope: 'class',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefFolder,
            memberName: methodName,
            memberKind: 'method',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const fnScope = methodInfo.functionScopeInfo
    const methodAttrs = fnScope != null && classdefSourceIndex != null
        ? classifyMethodAttributes(classdefSourceIndex, classdefInfo, fnScope.declarationNameId.range.start)
        : null
    if (
        allowTestMethod &&
        requestType === RequestType.References &&
        strictlyPrivateStatus !== 'unknown' &&
        !methodInfo.hasPrototypeInfo &&
        !hasPrivateFolderSegment(classdefCodeInfo.uri) &&
        fnScope != null &&
        classdefSourceIndex != null &&
        testClass(classdefSourceIndex, fnScope) === classdefInfo &&
        methodAttrs?.accessLevel === 'public' &&
        methodAttrs.isAbstract === false
    ) {
        const className = classdefInfo.declarationNameId.name
        const packageName = classdefCodeInfo.package
        const qualifiedClassName = packageName.length > 0 ? `${packageName}.${className}` : className
        return {
            kind: 'test_method',
            symbolScope: 'workspace',
            selectedDeclarationKind,
            canonicalDefKey: canonicalClassDefKey,
            classDefUri: classdefCodeInfo.uri,
            className,
            packageName,
            qualifiedClassName,
            name: methodName,
            declarations: [Location.create(classdefCodeInfo.uri, fnScope.declarationNameId.range)]
        }
    }

    const reason = strictlyPrivateStatus === 'unknown'
        ? 'Cross-file references for class methods with undetermined access attributes are not supported.'
        : 'Cross-file references for public, protected, or access-list instance methods are not supported because MATLAB receiver types are dynamic.'

    return {
        kind: 'unsupported',
        symbolScope: 'class',
        selectedDeclarationKind,
        reason,
        localLocations: localLocations.length > 0 ? localLocations : declarations,
        localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
    }
}

function classifyPropertyTarget (
    prop: ScopedNamedRange,
    classdefInfo: MatlabClassdefInfo,
    classdefEntry: Readonly<FileIndexEntry> | undefined,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind,
    trackedView?: TrackedFileInfoView
): TargetDescriptor {
    const classdefSourceIndex = SourceIndex.forEntry(classdefEntry, documentManager, trackedView)
    const { isConstant, isStrictlyPrivateAccess } = classifyPropertyAttributes(classdefSourceIndex, classdefInfo, prop)
    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    const declLoc = Location.create(classdefCodeInfo.uri, prop.range)
    const locs = localLocations.length > 0 ? localLocations : [declLoc]
    const decls = localDeclarations.length > 0 ? localDeclarations : [declLoc]

    if (isConstant === true) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class constant properties are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    if (isConstant === 'unknown' || isStrictlyPrivateAccess === 'unknown') {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class properties with undetermined attributes are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    // Authoritative source attribute parsing governs strict privacy because live MATLAB R2026b
    // `computeCodeData.p` misclassifies both `GetAccess=private, SetAccess=public` (`isPublic=0`)
    // and `Access={}` / `GetAccess={}, SetAccess={}` (`isPublic=1`).
    if (!isStrictlyPrivateAccess) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for public, protected, or externally accessible instance properties are not supported because MATLAB receiver types are dynamic.',
            localLocations: locs,
            localDeclarations: decls
        }
    }

    return {
        kind: 'local_class',
        symbolScope: 'class',
        selectedDeclarationKind,
        canonicalClassDefKey: canonicalFileKey(classdefCodeInfo.uri),
        classDefFolder: deriveClassDefFolder(classdefCodeInfo),
        memberName: prop.name,
        memberKind: 'property',
        localLocations: locs,
        localDeclarations: decls
    }
}

function mergeUniqueLocations (
    base: readonly Location[],
    extra: readonly Location[]
): Location[] {
    if (extra.length === 0) {
        return [...base]
    }
    const merged: Location[] = []
    const seen = new Set<string>()
    for (const locations of [base, extra]) {
        for (const loc of locations) {
            const key = referenceLocationKey(loc)
            if (!seen.has(key)) {
                seen.add(key)
                merged.push(loc)
            }
        }
    }
    return merged
}

function isRangeInImportStatement (
    ctx: ScopedVisitContext,
    range: Range,
    sourceIndex: SourceIndex | null
): boolean {
    for (const item of ctx.importTable.getPhysicalImportItems()) {
        for (const comp of item.components) {
            if (isPositionWithinRange(range.start, comp.range)) {
                return true
            }
        }
    }
    if (sourceIndex == null) {
        return false
    }
    const importRefs = ctx.scope.functionOrUnboundReferences.get('import')?.references
    if (importRefs == null || importRefs.length === 0) {
        return false
    }
    const targetOffset = sourceIndex.positionToOffset(range.start)
    for (const impRef of importRefs) {
        if (impRef.components.length !== 1 || impRef.components[0].name !== 'import') {
            continue
        }
        const impEnd = sourceIndex.positionToOffset(impRef.range.end)
        if (impEnd > targetOffset) {
            continue
        }
        let isTerminated = false
        for (let idx = impEnd; idx < targetOffset; idx++) {
            const ch = sourceIndex.text[idx]
            if (ch === ';' || ch === ',' || ch === '%' || ch === '(') {
                isTerminated = true
                break
            }
            if (sourceIndex.text.startsWith('...', idx)) {
                const nl = sourceIndex.text.indexOf('\n', idx + 3)
                if (nl < 0 || nl >= targetOffset) {
                    isTerminated = true
                    break
                }
                idx = nl
                continue
            }
            if (ch === '\n') {
                isTerminated = true
                break
            }
        }
        if (!isTerminated) {
            return true
        }
    }
    return false
}

function scopeHasDirectVariableBinding (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return scope.variables.has(varName) || scope.globals.has(varName)
    }
    return (
        scope.variables.has(varName) ||
        scope.globals.has(varName) ||
        scope.inputArgs.has(varName) ||
        scope.outputArgs.has(varName) ||
        (sourceIndex != null && parsePersistentDeclarations(sourceIndex, scope).has(varName))
    )
}

function hasEnclosingVariableBinding (
    varName: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null
): boolean {
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return scopeHasDirectVariableBinding(ctx.scope, varName, sourceIndex)
    }
    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
    for (let i = scopeChain.length - 1; i >= 0; i--) {
        if (scopeHasDirectVariableBinding(scopeChain[i], varName, sourceIndex)) {
            return true
        }
        // An own exact import suppresses unshared outer variables.
        if (importChain[i].getOwnExactByAlias().has(varName)) {
            return false
        }
    }
    return false
}

function collectImportAwareVariableLocations (
    varName: string,
    enclosingScope: MatlabFunctionScopeInfo,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null
): { locations: Location[], declarations: Location[], hasDescendantUnboundRef: boolean } {
    let ownerScope: MatlabFunctionScopeInfo = enclosingScope
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (cur.inputArgs.has(varName) || cur.outputArgs.has(varName)) {
            ownerScope = cur
            break
        }
        if (cur.globals.has(varName)) {
            return { locations: [], declarations: [], hasDescendantUnboundRef: false }
        }
        const hasDef = (cur.variables.get(varName)?.definitions.length ?? 0) > 0
        const isPersistentHere = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(varName)
        if (hasDef || isPersistentHere) {
            ownerScope = cur
            if (isPersistentHere) {
                break
            }
        } else if (cur.variables.has(varName)) {
            ownerScope = cur
        }
    }

    const ctxByScope = new Map<MatlabFunctionScopeInfo, ScopedVisitContext>()
    for (const ctx of ownedScopes) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
            ctxByScope.set(ctx.scope, ctx)
        }
    }

    const locations: Location[] = []
    const declarations: Location[] = []
    const seenLocs = new Set<string>()
    const seenDecls = new Set<string>()
    let hasDescendantUnboundRef = false

    const addLoc = (r: Range): void => {
        const k = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
        if (!seenLocs.has(k)) {
            seenLocs.add(k)
            locations.push(Location.create(codeInfo.uri, r))
        }
    }
    const addDecl = (r: Range): void => {
        const k = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
        if (!seenDecls.has(k)) {
            seenDecls.add(k)
            declarations.push(Location.create(codeInfo.uri, r))
        }
        addLoc(r)
    }

    const sweep = (scope: MatlabFunctionScopeInfo, isRoot: boolean, suppressedByExactImport: boolean): void => {
        if (!isRoot) {
            if (scope.inputArgs.has(varName) || scope.outputArgs.has(varName) || scope.globals.has(varName)) {
                return
            }
            if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, scope).has(varName)) {
                return
            }
        }

        const varInfo = scope.variables.get(varName)
        if (varInfo != null) {
            for (const def of varInfo.definitions) {
                if (def.components.length > 0 && def.components[0].name === varName) {
                    addDecl(def.components[0].range)
                }
            }
            for (const ref of varInfo.references) {
                if (ref.components.length > 0 && ref.components[0].name === varName) {
                    addLoc(ref.components[0].range)
                }
            }
        }

        if (sourceIndex != null) {
            const pRanges = parsePersistentDeclarations(sourceIndex, scope).get(varName)
            if (pRanges != null) {
                for (const pRange of pRanges) {
                    addDecl(pRange)
                }
            }
        }

        const scopeCtx = ctxByScope.get(scope)
        const suppressedHere =
            !isRoot &&
            (suppressedByExactImport || scopeCtx?.importTable.getOwnExactByAlias().has(varName) === true) &&
            !scope.variables.has(varName)

        if (!suppressedHere) {
            const unboundRefs = scope.functionOrUnboundReferences.get(varName)?.references ?? []
            for (const ref of unboundRefs) {
                if (ref.components.length === 0 || ref.components[0].name !== varName) {
                    continue
                }
                if (scopeCtx != null && isRangeInImportStatement(scopeCtx, ref.components[0].range, sourceIndex)) {
                    continue
                }
                if (sourceIndex != null && recoverDottedChainAt(sourceIndex, ref.components).isFunctionHandle) {
                    continue
                }
                addLoc(ref.components[0].range)
                if (!isRoot) {
                    hasDescendantUnboundRef = true
                }
            }
        }

        for (const nestedFn of scope.functionScopes.values()) {
            if (nestedFn.functionScopeInfo != null) {
                sweep(nestedFn.functionScopeInfo, false, suppressedHere)
            }
        }
    }

    sweep(ownerScope, true, false)
    return { locations, declarations, hasDescendantUnboundRef }
}

function classifyVariableTarget (
    varName: string,
    enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    localLocations: Location[],
    localDeclarations: Location[],
    hasDescendantUnboundRef: boolean = false
): TargetDescriptor {
    if (enclosingScope instanceof MatlabGlobalScopeInfo) {
        if (enclosingScope.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        return {
            kind: 'unsupported',
            symbolScope: 'workspace',
            selectedDeclarationKind: 'script_var',
            reason: `Cross-file references for top-level script variable "${varName}" are not supported because MATLAB scripts share their caller or base workspace.`,
            localLocations,
            localDeclarations
        }
    }

    // Function scope: mirror MATLAB lexical/global/persistent binding across nested function chains
    let ownerScope: MatlabFunctionScopeInfo = enclosingScope
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (cur.inputArgs.has(varName) || cur.outputArgs.has(varName)) {
            ownerScope = cur
            break
        }
        if (cur.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        const hasDef = (cur.variables.get(varName)?.definitions.length ?? 0) > 0
        const isPersistentHere = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(varName)
        if (hasDef || isPersistentHere) {
            ownerScope = cur
            if (isPersistentHere) {
                break
            }
        } else if (cur.variables.has(varName)) {
            ownerScope = cur
        }
    }

    const isPersistent = sourceIndex != null && parsePersistentDeclarations(sourceIndex, ownerScope).has(varName)
    if (isPersistent) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'persistent_var',
            selectedDeclarationKind: 'persistent_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    const isNestedShared = ownerScope !== enclosingScope ||
        hasDescendantUnboundRef ||
        hasDescendantNestedReferenceToVar(ownerScope, varName, sourceIndex)

    if (isNestedShared) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'nested_shared_var',
            selectedDeclarationKind: 'nested_shared_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    return {
        kind: 'local_file',
        symbolScope: 'file',
        localSubtype: 'function_local_var',
        selectedDeclarationKind: 'function_local_var',
        symbolName: varName,
        localLocations,
        localDeclarations
    }
}

function resolveVarMemberInClass (
    varRef: Identifier,
    selectedComponentIndex: number,
    enclosingScope: MatlabFunctionScopeInfo,
    codeInfo: MatlabCodeInfo,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    trackedView?: TrackedFileInfoView,
    sourceIndex: SourceIndex | null = null,
    requestType?: RequestType,
    isDefinition: boolean = false
): TargetDescriptor | null {
    if (selectedComponentIndex <= 0 || varRef.components.length < 2) {
        return null
    }
    const firstComponentName = varRef.components[0].name
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (functionScopeHasShadowingDeclaration(cur, firstComponentName, true)) {
            if (getDirectPresumedClassInstanceName(cur) === firstComponentName) {
                const memberName = varRef.components[1].name
                const classInfo = codeInfo.associatedClassInfo
                const classdefInfo = classInfo?.classdefInfo
                if (classInfo != null && classdefInfo != null) {
                    const prop = classInfo.properties.get(memberName)
                    if (prop != null) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for nested member access on properties are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        const classdefEntry = trackedView != null
                            ? trackedView.getEntry(classdefInfo.parentScope.codeInfo.uri)
                            : fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
                        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage', trackedView)
                    }
                    const method = classInfo.functionScopes.get(memberName)
                    if (method != null && !method.isConstructor) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for chained member access are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        const chain = sourceIndex != null ? recoverDottedChainAt(sourceIndex, varRef.components) : null
                        const allowTestMethod =
                            !isDefinition &&
                            cur === enclosingScope &&
                            cur.parentScope === classdefInfo &&
                            isUnmodifiedInstanceReceiver(cur, firstComponentName, sourceIndex, classdefInfo) &&
                            chain?.hasChainedAccessAfterCallOrIndex !== true &&
                            chain?.hasDynamicMemberAccess !== true &&
                            chain?.parseAmbiguous !== true
                        return classifyMethodTarget(
                            method,
                            memberName,
                            classInfo,
                            fileInfoIndex,
                            documentManager,
                            localLocations,
                            localDeclarations,
                            'usage',
                            trackedView,
                            requestType,
                            allowTestMethod
                        )
                    }
                }
            }
            break
        }
    }
    return null
}

/**
 * Collects bare calls to `fnName` within scopes reachable from `containerScope` that
 * could resolve to the local/nested function `fnName` at runtime but cannot be statically
 * confirmed because of an own or intervening ambiguous `import` statement.
 */
function collectAmbiguousLocalFunctionCandidates (
    fnName: string,
    containerScope: FunctionParentScope,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []

    for (const ctx of ownedScopes) {
        if (!(containerScope instanceof MatlabGlobalScopeInfo) && !(containerScope instanceof MatlabClassdefInfo)) {
            if (!(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            const inContainer = ctx.scope === containerScope ||
                ctx.parentFunctionScopes.includes(containerScope)
            if (!inContainer) {
                continue
            }
        }

        const refs = ctx.scope.functionOrUnboundReferences.get(fnName)?.references ?? []
        if (refs.length === 0) {
            continue
        }

        for (const ref of refs) {
            if (ref.components.length !== 1 || ref.components[0].name !== fnName) {
                continue
            }
            const binding = findLocalFunctionOrMethodBinding(fnName, ref.firstArgIdName, ctx, codeInfo)
            if (binding?.kind === 'ambiguous_import') {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: ref.components[0].range,
                    expression: fnName,
                    reason: binding.reason
                })
            }
        }
    }

    return unresolved
}

function collectImportAwareLocalFunctionLocations (
    fnScope: MatlabFunctionScopeInfo,
    fnName: string,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo
): Location[] {
    const locations: Location[] = [Location.create(codeInfo.uri, fnScope.declarationNameId.range)]
    const seen = new Set<string>([
        `${fnScope.declarationNameId.range.start.line}:${fnScope.declarationNameId.range.start.character}-${fnScope.declarationNameId.range.end.line}:${fnScope.declarationNameId.range.end.character}`
    ])
    const containerScope = fnScope.parentScope

    for (const ctx of ownedScopes) {
        if (!(containerScope instanceof MatlabGlobalScopeInfo) && !(containerScope instanceof MatlabClassdefInfo)) {
            if (!(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            const inContainer = ctx.scope === containerScope ||
                ctx.parentFunctionScopes.includes(containerScope)
            if (!inContainer) {
                continue
            }
        }

        const refs = ctx.scope.functionOrUnboundReferences.get(fnName)?.references ?? []
        for (const ref of refs) {
            if (ref.components.length !== 1 || ref.components[0].name !== fnName) {
                continue
            }
            const binding = findLocalFunctionOrMethodBinding(fnName, ref.firstArgIdName, ctx, codeInfo)
            if (binding?.kind === 'function' && binding.fnInfo.functionScopeInfo === fnScope) {
                const r = ref.components[0].range
                const rk = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
                if (!seen.has(rk)) {
                    seen.add(rk)
                    locations.push(Location.create(codeInfo.uri, r))
                }
            }
        }
    }

    return locations
}

/**
 * Inspects the cursor position in `uri` using ONLY the already-indexed file AST
 * and normalized source (no workspace barrier or PathResolver calls yet).
 * Returns either a finalized `TargetDescriptor` (for local/class/declaration/unsupported
 * targets) or an `ExternalUsageProbe` that requires PathResolver + workspace resolution.
 */
export function inspectTargetLocally (
    uri: string,
    position: Position,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    requestType: RequestType,
    trackedView?: TrackedFileInfoView
): LocalTargetInspection {
    const entry = trackedView != null ? trackedView.getEntry(uri) : fileInfoIndex.getEntry(uri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (codeInfo == null) {
        return { kind: 'none' }
    }

    const sourceIndex = SourceIndex.forEntry(entry, documentManager, trackedView)
    const localRes = findLocalReferencesAndDefinitions(uri, position, fileInfoIndex, documentManager, requestType, trackedView)
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo

    // 1. Inside classdef block: check classdef name, prototypes, enumerations, properties
    if (classScope != null && classdefInfo != null && isPositionWithinRange(position, classdefInfo.range)) {
        if (isPositionWithinRange(position, classdefInfo.declarationNameId.range)) {
            return buildClassTarget(codeInfo, classScope, 'classdef', localLocations, localDeclarations)
        }

        // Check method prototypes declared in this classdef file
        for (const [methodName, methodInfo] of classScope.functionScopes.entries()) {
            const proto = methodInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === canonicalFileKey(codeInfo.uri) &&
                isPositionWithinRange(position, proto.declarationNameId.range)
            ) {
                return classifyMethodTarget(methodInfo, methodName, classScope, fileInfoIndex, documentManager, localLocations, localDeclarations, 'prototype', trackedView)
            }
        }

        // Check enumeration members (explicitly unsupported)
        for (const enumInfo of classScope.enumerations.values()) {
            if (isPositionWithinRange(position, enumInfo.range)) {
                const declLoc = Location.create(codeInfo.uri, enumInfo.range)
                return {
                    kind: 'unsupported',
                    symbolScope: 'class',
                    selectedDeclarationKind: 'enum_member',
                    reason: 'Cross-file references for class enumeration members are not supported.',
                    localLocations: [declLoc],
                    localDeclarations: [declLoc]
                }
            }
        }

        // Check properties (constant / public / protected / access-list -> unsupported; strictly private non-constant -> local_class)
        for (const prop of classScope.properties.values()) {
            if (isPositionWithinRange(position, prop.range)) {
                return classifyPropertyTarget(prop, classdefInfo, entry, documentManager, localLocations, localDeclarations, 'property', trackedView)
            }
        }
    }

    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
    const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

    // 2. Check function / method declaration name in the enclosing function scope
    if (
        enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
        isPositionWithinRange(position, enclosingCtx.scope.declarationNameId.range)
    ) {
        const fnScope = enclosingCtx.scope
        const fnName = fnScope.declarationNameId.name
        if (fnName.includes('.')) {
            const declLoc = Location.create(codeInfo.uri, fnScope.declarationNameId.range)
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind: 'property_accessor',
                reason: 'Cross-file references for property access or converter methods are not supported.',
                localLocations: [declLoc],
                localDeclarations: [declLoc]
            }
        }

        if (fnScope.functionInfo.isMethod) {
            const methodDeclKind: SelectedDeclarationKind = fnScope.functionInfo.isConstructor
                ? 'constructor'
                : (fnScope.parentScope instanceof MatlabClassdefInfo ? 'inline_method' : 'external_method')
            return classifyMethodTarget(
                fnScope.functionInfo,
                fnName,
                codeInfo.associatedClassInfo,
                fileInfoIndex,
                documentManager,
                localLocations,
                localDeclarations,
                methodDeclKind,
                trackedView,
                requestType,
                methodDeclKind === 'inline_method'
            )
        }

        if (fnScope.functionInfo.isPublic) {
            return buildPrimaryFunctionTarget(codeInfo, fnScope, 'primary_function', requestType, localLocations, localDeclarations)
        }

        const isNestedFn = fnScope.parentScope instanceof MatlabFunctionScopeInfo
        const unresolvedLocalCandidates = collectAmbiguousLocalFunctionCandidates(
            fnName,
            fnScope.parentScope,
            ownedScopes,
            codeInfo
        )
        const importAwareLocalLocations = collectImportAwareLocalFunctionLocations(
            fnScope,
            fnName,
            ownedScopes,
            codeInfo
        )
        const declLoc = Location.create(codeInfo.uri, fnScope.declarationNameId.range)
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
            selectedDeclarationKind: isNestedFn ? 'nested_function' : 'local_function',
            symbolName: fnName,
            localLocations: importAwareLocalLocations,
            localDeclarations: [declLoc],
            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
        }
    }

    // 3. Check variables in enclosing scope (definitions, references, and `persistent` declarations)
    for (const varInfo of enclosingCtx.scope.variables.values()) {
        for (const [isDef, list] of [[true, varInfo.definitions], [false, varInfo.references]] as const) {
            for (const varOccurrence of list) {
                if (!isPositionWithinRange(position, varOccurrence.range)) {
                    continue
                }
                const selectedIdx = varOccurrence.components.findIndex(c => isPositionWithinRange(position, c.range))
                if (selectedIdx < 0) {
                    continue
                }
                if (selectedIdx === 0) {
                    const varName = varOccurrence.components[0].name
                    let effectiveLocations = localLocations
                    let effectiveDeclarations = localDeclarations
                    let hasDescendantUnboundRef = false
                    if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                        const importAware = collectImportAwareVariableLocations(
                            varName,
                            enclosingCtx.scope,
                            ownedScopes,
                            codeInfo,
                            sourceIndex
                        )
                        effectiveLocations = mergeUniqueLocations(localLocations, importAware.locations)
                        effectiveDeclarations = mergeUniqueLocations(localDeclarations, importAware.declarations)
                        hasDescendantUnboundRef = importAware.hasDescendantUnboundRef
                    }
                    return classifyVariableTarget(
                        varName,
                        enclosingCtx.scope,
                        sourceIndex,
                        effectiveLocations,
                        effectiveDeclarations,
                        hasDescendantUnboundRef
                    )
                }
                if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                    const resolvedMember = resolveVarMemberInClass(
                        varOccurrence,
                        selectedIdx,
                        enclosingCtx.scope,
                        codeInfo,
                        fileInfoIndex,
                        documentManager,
                        localLocations,
                        localDeclarations,
                        trackedView,
                        sourceIndex,
                        requestType,
                        isDef
                    )
                    if (resolvedMember != null) {
                        return resolvedMember
                    }
                }
                return {
                    kind: 'unsupported',
                    symbolScope: 'file',
                    selectedDeclarationKind: 'usage',
                    reason: 'Cross-file references for untyped dotted member access are not supported because MATLAB receiver types are dynamic.',
                    localLocations,
                    localDeclarations
                }
            }
        }
    }

    if (sourceIndex != null && enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
        const persistentDecls = parsePersistentDeclarations(sourceIndex, enclosingCtx.scope)
        for (const [pName, pRanges] of persistentDecls.entries()) {
            if (pRanges.some(r => isPositionWithinRange(position, r))) {
                const importAware = collectImportAwareVariableLocations(
                    pName,
                    enclosingCtx.scope,
                    ownedScopes,
                    codeInfo,
                    sourceIndex
                )
                return classifyVariableTarget(
                    pName,
                    enclosingCtx.scope,
                    sourceIndex,
                    mergeUniqueLocations(localLocations, importAware.locations),
                    mergeUniqueLocations(localDeclarations, importAware.declarations),
                    importAware.hasDescendantUnboundRef
                )
            }
        }
    }

    // 4. Check classReferences + Dot-Member Recovery (e.g., LocalClass.staticMethod, PropProbe.CONST_A, ColorEnum.Red)
    const assocClassInfo = classScope ?? codeInfo.associatedClassInfo
    const assocClassdefInfo = assocClassInfo?.classdefInfo
    const assocClassdefEntry = assocClassdefInfo != null
        ? (trackedView != null
                ? trackedView.getEntry(assocClassdefInfo.parentScope.codeInfo.uri)
                : fileInfoIndex.getEntry(assocClassdefInfo.parentScope.codeInfo.uri))
        : undefined
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            if (sourceIndex != null) {
                const recovered = recoverClassRefMember(sourceIndex, classRef)
                if (recovered.trailingComponents.length > 0) {
                    const trailingIdx = recovered.trailingComponents.findIndex(c => isPositionWithinRange(position, c.range))
                    if (trailingIdx >= 0) {
                        // Fast-path: non-packaged self-class member access inside the defining class or @Class folder
                        if (
                            trailingIdx === 0 &&
                            assocClassInfo != null &&
                            assocClassdefInfo != null &&
                            assocClassdefInfo.declarationNameId.name === classRef.name &&
                            assocClassdefInfo.parentScope.codeInfo.package.length === 0 &&
                            assocClassdefEntry != null
                        ) {
                            const selfMember = classifyMemberInDefinitionFile(
                                assocClassdefEntry,
                                recovered.trailingComponents[0].name,
                                fileInfoIndex,
                                documentManager,
                                localLocations,
                                localDeclarations,
                                trackedView
                            )
                            if (selfMember != null) {
                                return selfMember
                            }
                        }
                        const prefixComponents = splitClassRefComponents(sourceIndex, classRef)
                        const allComponents = [...prefixComponents, ...recovered.trailingComponents]
                        const selectedIdx = prefixComponents.length + trailingIdx
                        const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                        return {
                            kind: 'external_usage',
                            expressionComponents: allComponents,
                            selectedComponentIndex: selectedIdx,
                            enclosingScope: refCtx.scope,
                            scopeImports: refCtx.importTable,
                            sitePosition: classRef.range.start,
                            isFromClassReference: true,
                            isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                        }
                    }
                }
            }

            if (isPositionWithinRange(position, classRef.range)) {
                // If cursor is on this file's own class name (non-packaged), normalize directly to classdef
                if (
                    classScope != null &&
                    classdefInfo != null &&
                    classdefInfo.declarationNameId.name === classRef.name &&
                    codeInfo.package.length === 0
                ) {
                    return buildClassTarget(codeInfo, classScope, 'usage', localLocations, localDeclarations)
                }

                const prefixComponents = sourceIndex != null
                    ? splitClassRefComponents(sourceIndex, classRef)
                    : [classRef]
                let selectedIdx = prefixComponents.findIndex(c => isPositionWithinRange(position, c.range))
                if (selectedIdx < 0) {
                    selectedIdx = prefixComponents.length - 1
                }
                const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                return {
                    kind: 'external_usage',
                    expressionComponents: prefixComponents,
                    selectedComponentIndex: selectedIdx,
                    enclosingScope: refCtx.scope,
                    scopeImports: refCtx.importTable,
                    sitePosition: classRef.range.start,
                    isFromClassReference: true,
                    isAmbiguousSyntax: false
                }
            }
        }
    }

    // 5. Check functionOrUnboundReferences + Dot-Member Recovery (handles whitespace/multiline dots too)
    for (const refInfo of enclosingCtx.scope.functionOrUnboundReferences.values()) {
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

            const selectedIdx = recovered.components.findIndex(c => isPositionWithinRange(position, c.range))
            if (selectedIdx < 0) {
                continue
            }

            // Cursor on `import` keyword itself
            if (recovered.components.length === 1 && recovered.components[0].name === 'import') {
                return { kind: 'none' }
            }

            // Before nested exact-import / local-function / external-usage resolution, check
            // whether the leading identifier binds to an enclosing variable, parameter, global,
            // or persistent declaration (excluding `@fn` handles and `import` statement items).
            const leadingComp = recovered.components[0]
            if (
                leadingComp != null &&
                !recovered.isFunctionHandle &&
                !isRangeInImportStatement(enclosingCtx, leadingComp.range, sourceIndex) &&
                hasEnclosingVariableBinding(leadingComp.name, enclosingCtx, sourceIndex)
            ) {
                if (selectedIdx === 0) {
                    if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                        const importAware = collectImportAwareVariableLocations(
                            leadingComp.name,
                            enclosingCtx.scope,
                            ownedScopes,
                            codeInfo,
                            sourceIndex
                        )
                        return classifyVariableTarget(
                            leadingComp.name,
                            enclosingCtx.scope,
                            sourceIndex,
                            importAware.locations,
                            importAware.declarations,
                            importAware.hasDescendantUnboundRef
                        )
                    }
                    return classifyVariableTarget(
                        leadingComp.name,
                        enclosingCtx.scope,
                        sourceIndex,
                        localLocations,
                        localDeclarations
                    )
                }
                if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                    const syntheticVarOccurrence: Identifier = {
                        name: recovered.components.map(c => c.name).join('.'),
                        range: {
                            start: recovered.components[0].range.start,
                            end: recovered.components[recovered.components.length - 1].range.end
                        },
                        components: [...recovered.components]
                    }
                    const resolvedMember = resolveVarMemberInClass(
                        syntheticVarOccurrence,
                        selectedIdx,
                        enclosingCtx.scope,
                        codeInfo,
                        fileInfoIndex,
                        documentManager,
                        localLocations,
                        localDeclarations,
                        trackedView,
                        sourceIndex,
                        requestType
                    )
                    if (resolvedMember != null) {
                        return resolvedMember
                    }
                }
                return {
                    kind: 'unsupported',
                    symbolScope: 'file',
                    selectedDeclarationKind: 'usage',
                    reason: 'Cross-file references for untyped dotted member access are not supported because MATLAB receiver types are dynamic.',
                    localLocations,
                    localDeclarations
                }
            }

            // Bare single-component identifier: check local/nested function or method binding FIRST
            let ambiguousImportReason: string | undefined
            if (recovered.components.length === 1 && selectedIdx === 0) {
                const bareName = recovered.components[0].name
                const localBinding = findLocalFunctionOrMethodBinding(bareName, ref.firstArgIdName, enclosingCtx, codeInfo)
                if (localBinding != null) {
                    if (localBinding.kind === 'ambiguous_import') {
                        ambiguousImportReason = localBinding.reason
                    } else if (localBinding.kind === 'function') {
                        const fnScope = localBinding.fnInfo.functionScopeInfo
                        if (localBinding.fnInfo.isPublic && fnScope != null) {
                            return buildPrimaryFunctionTarget(codeInfo, fnScope, 'usage', requestType, localLocations, localDeclarations)
                        }
                        const isNestedFn = fnScope != null && fnScope.parentScope instanceof MatlabFunctionScopeInfo
                        const unresolvedLocalCandidates = fnScope != null
                            ? collectAmbiguousLocalFunctionCandidates(bareName, fnScope.parentScope, ownedScopes, codeInfo)
                            : []
                        const importAwareLocalLocations = fnScope != null
                            ? collectImportAwareLocalFunctionLocations(fnScope, bareName, ownedScopes, codeInfo)
                            : localLocations
                        const importAwareLocalDecls = fnScope != null
                            ? [Location.create(codeInfo.uri, fnScope.declarationNameId.range)]
                            : localDeclarations
                        return {
                            kind: 'local_file',
                            symbolScope: 'file',
                            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
                            selectedDeclarationKind: 'usage',
                            symbolName: bareName,
                            localLocations: importAwareLocalLocations,
                            localDeclarations: importAwareLocalDecls,
                            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
                        }
                    } else {
                        const activeImports = enclosingCtx.importTable.getActiveImportsAt(ref.range.start)
                        const allowTestMethod =
                            enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
                            classdefInfo != null &&
                            enclosingCtx.scope.parentScope === classdefInfo &&
                            !recovered.isFunctionHandle &&
                            !recovered.hasChainedAccessAfterCallOrIndex &&
                            !recovered.hasDynamicMemberAccess &&
                            !recovered.parseAmbiguous &&
                            !hasTrailingAtOperator(sourceIndex, recovered.components[0].range.end) &&
                            ref.firstArgIdName != null &&
                            isUnmodifiedInstanceReceiver(enclosingCtx.scope, ref.firstArgIdName, sourceIndex, classdefInfo) &&
                            !activeImports.isAmbiguous &&
                            activeImports.wildcardPrefixes.length === 0
                        return classifyMethodTarget(
                            localBinding.methodInfo,
                            localBinding.name,
                            codeInfo.associatedClassInfo,
                            fileInfoIndex,
                            documentManager,
                            localLocations,
                            localDeclarations,
                            'usage',
                            trackedView,
                            requestType,
                            allowTestMethod
                        )
                    }
                }
            }

            return {
                kind: 'external_usage',
                expressionComponents: recovered.components,
                selectedComponentIndex: selectedIdx,
                enclosingScope: enclosingCtx.scope,
                scopeImports: enclosingCtx.importTable,
                sitePosition: ref.range.start,
                isFromClassReference: false,
                isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                    recovered.hasDynamicMemberAccess ||
                    recovered.parseAmbiguous ||
                    ambiguousImportReason != null,
                ambiguousImportReason
            }
        }
    }

    // 6. Anonymous function lambda parameter check (strictly target-specific)
    if (sourceIndex != null) {
        const lambdaHit = findAnonymousLambdaParamAtPosition(sourceIndex, position)
        if (lambdaHit != null) {
            return {
                kind: 'unsupported',
                symbolScope: 'file',
                selectedDeclarationKind: 'lambda_param',
                reason: `Anonymous function lambda parameter "${lambdaHit.paramName}" is not supported for reference search.`,
                localLocations: [],
                localDeclarations: []
            }
        }
    }

    return { kind: 'none' }
}

// ============================================================================
// External Usage Site -> Canonical TargetDescriptor Resolution
// ============================================================================

async function ensureDefinitionIndexed (
    defUri: string,
    fileInfoIndex: FileInfoIndex,
    indexer: Indexer,
    trackedView?: TrackedFileInfoView
): Promise<Readonly<FileIndexEntry> | undefined> {
    const existing = fileInfoIndex.getEntry(defUri)
    if (existing?.status === 'ok' && existing.codeInfo != null) {
        return trackedView != null ? trackedView.getEntry(defUri) : existing
    }
    if (existing?.status === 'error' || existing?.status === 'skippedSizeLimit') {
        return trackedView != null ? trackedView.getEntry(defUri) : existing
    }
    if (typeof indexer.indexFileFromDisk === 'function') {
        await indexer.indexFileFromDisk(defUri)
    } else {
        await indexer.indexFile(defUri)
    }
    return trackedView != null ? trackedView.getEntry(defUri) : fileInfoIndex.getEntry(defUri)
}

function classifyMemberInDefinitionFile (
    defEntry: Readonly<FileIndexEntry>,
    memberName: string,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    trackedView?: TrackedFileInfoView
): TargetDescriptor | null {
    const defCodeInfo = defEntry.codeInfo
    if (defCodeInfo == null) {
        return null
    }
    const classInfo = defCodeInfo.globalScopeInfo.classScope ?? defCodeInfo.associatedClassInfo
    const classdefInfo = classInfo?.classdefInfo
    if (classInfo == null || classdefInfo == null) {
        return null
    }

    const method = classInfo.functionScopes.get(memberName)
    if (method != null) {
        return classifyMethodTarget(method, memberName, classInfo, fileInfoIndex, documentManager, localLocations, localDeclarations, 'usage', trackedView)
    }

    const prop = classInfo.properties.get(memberName)
    if (prop != null) {
        const classdefEntry = trackedView != null
            ? trackedView.getEntry(classdefInfo.parentScope.codeInfo.uri)
            : fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage', trackedView)
    }

    const enumMember = classInfo.enumerations.get(memberName)
    if (enumMember != null) {
        const declLoc = Location.create(classdefInfo.parentScope.codeInfo.uri, enumMember.range)
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind: 'usage',
            reason: 'Cross-file references for class enumeration members are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    return null
}

async function resolveExternalUsageToTarget (
    probe: ExternalUsageProbe,
    sourceUri: string,
    deps: TargetResolutionDependencies
): Promise<TargetDescriptor> {
    const localRes = findLocalReferencesAndDefinitions(
        sourceUri,
        probe.expressionComponents[probe.selectedComponentIndex].range.start,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.trackedView
    )
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const selectedSlice = probe.expressionComponents
        .slice(0, probe.selectedComponentIndex + 1)
        .map(c => c.name)
    const selectedName = selectedSlice[selectedSlice.length - 1]
    if (probe.ambiguousImportReason != null) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind: 'usage',
            reason: `Ambiguous import prevents static resolution of "${selectedSlice.join('.')}": ${probe.ambiguousImportReason}`,
            localLocations: [],
            localDeclarations: []
        }
    }
    const activeImports = probe.scopeImports.getActiveImportsAt(probe.sitePosition)
    const candidateExprs = buildImportExpandedExpressions(selectedSlice, activeImports)

    const tryResolveTargetExpr = async (expr: string): Promise<TargetDescriptor | 'not_found' | 'directory'> => {
        const helper = indexedPrivateFunction(expr, sourceUri, deps)
        if (helper != null) {
            return buildPrimaryFunctionTarget(helper.info, helper.fn, 'usage', deps.requestType, localLocations, localDeclarations)
        }
        const res = await resolveExpressionFileOnly(expr, sourceUri, '', deps.pathResolver)
        if (res.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${expr}": ${res.message}`)
        }
        if (res.status === 'directory') {
            return 'directory'
        }
        if (res.status === 'resolved') {
            const defEntry = await ensureDefinitionIndexed(res.uri, deps.fileInfoIndex, deps.indexer, deps.trackedView)
            const defCodeInfo = defEntry?.status === 'ok' ? defEntry.codeInfo : undefined
            if (defEntry == null || defCodeInfo == null) {
                const reason = defEntry?.status === 'skippedSizeLimit'
                    ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${res.uri}`
                    : (defEntry?.errorInfo ?? `Target declaration file "${res.uri}" could not be indexed.`)
                const wsConfig = await ConfigurationManager.getConfiguration()
                const isExternalOrIneligible = deps.workspaceIndexer.isUriEligibleForWorkspace != null &&
                    !deps.workspaceIndexer.isUriEligibleForWorkspace(res.uri, wsConfig)
                if (isExternalOrIneligible) {
                    return {
                        kind: 'unsupported',
                        symbolScope: 'workspace',
                        selectedDeclarationKind: 'usage',
                        reason: `Target declaration is outside the indexed workspace or excluded by workspace ignore rules (${reason}).`,
                        localLocations: [],
                        localDeclarations: []
                    }
                }
                throw new ResponseError(ErrorCodes.InternalError, reason)
            }

            // 1. Does the resolved file define a class whose name matches selectedName?
            const classScope = defCodeInfo.globalScopeInfo.classScope
            if (classScope?.classdefInfo?.declarationNameId.name === selectedName) {
                return buildClassTarget(defCodeInfo, classScope, 'usage', localLocations, localDeclarations)
            }

            // 2. Does the resolved file define a primary public function matching selectedName?
            const primaryFn = defCodeInfo.globalScopeInfo.functionScopes.get(selectedName)
            if (primaryFn?.isPublic === true && primaryFn.functionScopeInfo != null && !primaryFn.isMethod) {
                return buildPrimaryFunctionTarget(defCodeInfo, primaryFn.functionScopeInfo, 'usage', deps.requestType, localLocations, localDeclarations)
            }

            // 3. `resolveNameToPath('Calculator.power')` resolves to `Calculator.m` -> inspect member!
            const memberTarget = classifyMemberInDefinitionFile(
                defEntry,
                selectedName,
                deps.fileInfoIndex,
                deps.documentManager,
                localLocations,
                localDeclarations,
                deps.trackedView
            )
            if (memberTarget != null) {
                return memberTarget
            }

            return 'not_found'
        }

        // Fallback for `@ClassFolder` supplementary methods (`AtClass.helper` -> '' while `AtClass` -> `@AtClass/AtClass.m`)
        const lastDot = expr.lastIndexOf('.')
        if (lastDot > 0) {
            const classPrefix = expr.slice(0, lastDot)
            const memberName = expr.slice(lastDot + 1)
            const classRes = await resolveExpressionFileOnly(classPrefix, sourceUri, '', deps.pathResolver)
            if (classRes.status === 'error') {
                throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${classPrefix}": ${classRes.message}`)
            }
            if (classRes.status === 'resolved') {
                const defEntry = await ensureDefinitionIndexed(classRes.uri, deps.fileInfoIndex, deps.indexer, deps.trackedView)
                if (defEntry == null || defEntry.status !== 'ok' || defEntry.codeInfo == null) {
                    const reason = defEntry?.status === 'skippedSizeLimit'
                        ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${classRes.uri}`
                        : (defEntry?.errorInfo ?? `Target declaration file "${classRes.uri}" could not be indexed.`)
                    const wsConfig = await ConfigurationManager.getConfiguration()
                    const isExternalOrIneligible = deps.workspaceIndexer.isUriEligibleForWorkspace != null &&
                        !deps.workspaceIndexer.isUriEligibleForWorkspace(classRes.uri, wsConfig)
                    if (isExternalOrIneligible) {
                        return {
                            kind: 'unsupported',
                            symbolScope: 'workspace',
                            selectedDeclarationKind: 'usage',
                            reason: `Target declaration is outside the indexed workspace or excluded by workspace ignore rules (${reason}).`,
                            localLocations: [],
                            localDeclarations: []
                        }
                    }
                    throw new ResponseError(ErrorCodes.InternalError, reason)
                }
                const memberTarget = classifyMemberInDefinitionFile(
                    defEntry,
                    memberName,
                    deps.fileInfoIndex,
                    deps.documentManager,
                    localLocations,
                    localDeclarations,
                    deps.trackedView
                )
                if (memberTarget != null) {
                    return memberTarget
                }
            }
        }

        return 'not_found'
    }

    let sawDirectory = false
    for (const expr of candidateExprs) {
        const outcome = await tryResolveTargetExpr(expr)
        if (outcome === 'directory') {
            sawDirectory = true
            continue
        }
        if (outcome !== 'not_found') {
            return outcome
        }
    }

    // Check if cursor was on a package namespace segment (e.g. `aa` or `internal` in `aa.internal.validate`)
    if (sawDirectory || probe.selectedComponentIndex < probe.expressionComponents.length - 1) {
        const fullExpr = probe.expressionComponents.map(c => c.name).join('.')
        const fullCheck = await resolveExpressionFileOnly(fullExpr, sourceUri, '', deps.pathResolver)
        if (fullCheck.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${fullExpr}": ${fullCheck.message}`)
        }
        if (sawDirectory || fullCheck.status === 'resolved') {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'usage',
                reason: 'Cross-file references for package namespace segments are not supported; place cursor on a function, class, or static method.',
                localLocations,
                localDeclarations
            }
        }
    }

    return {
        kind: 'unsupported',
        symbolScope: 'file',
        selectedDeclarationKind: 'usage',
        reason: `Could not resolve symbol "${selectedSlice.join('.')}" to a declaration on the MATLAB path.`,
        localLocations,
        localDeclarations
    }
}

/**
 * Resolves the canonical `TargetDescriptor` at `(uri, position)`, normalizing both
 * declaration-site and usage-site requests.
 */
export async function resolveTargetDescriptor (
    uri: string,
    position: Position,
    deps: TargetResolutionDependencies
): Promise<TargetDescriptor> {
    const localInspection = inspectTargetLocally(
        uri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.trackedView
    )
    if (localInspection.kind !== 'external_usage') {
        return localInspection
    }
    return await resolveExternalUsageToTarget(localInspection, uri, deps)
}
