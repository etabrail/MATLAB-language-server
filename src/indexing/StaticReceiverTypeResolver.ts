// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import {
    ErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    Identifier,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    TrackedFileInfoView
} from './FileInfoIndex'
import {
    ExternalClassMetadata,
    ExternalClassMetadataProvider
} from './ClassHierarchyIndex'
import {
    ActiveImportsSnapshot,
    collectOwnedScopes,
    functionScopeHasShadowingDeclaration,
    getDirectPresumedClassInstanceName,
    getScopeUri,
    parsePersistentDeclarations,
    readDottedIdentifierAt,
    ScopedVisitContext,
    skipBalancedDelimited,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex
} from './MatlabSourceRecovery'
import { DYNAMIC_EXECUTION_BUILTINS, getPrimaryArgumentsOutputType, parseArgumentsBlockTypes } from './DynamicDispatchAnalyzer'
import PathResolver, { PathResolutionResult } from '../providers/navigation/PathResolver'
import {
    createFileExternalTarget,
    createMetadataExternalTarget,
    ExternalTarget,
    externalTargetKey
} from '../providers/navigation/ExternalTarget'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    joinNormalizedPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import { AmbiguityCode } from '../providers/navigation/MatlabNavigationProtocol'

export type StaticReceiverCandidateInfo =
    | {
        readonly kind: 'local'
        readonly label: string
        readonly uri: string
        readonly range: Range
    }
    | {
        readonly kind: 'external'
        readonly label: string
        readonly externalTarget: ExternalTarget
    }
    | {
        readonly kind: 'label'
        readonly label: string
    }

export type ResolvedClassHandle =
    | {
        readonly kind: 'workspace_class'
        readonly canonicalKey: string
        readonly uri: string
        readonly qualifiedName: string
        readonly codeInfo: MatlabCodeInfo
        readonly classInfo: MatlabClassInfo
        readonly classdefInfo: MatlabClassdefInfo
        readonly sourceIndex: SourceIndex | null
    }
    | {
        readonly kind: 'external_class'
        readonly qualifiedName: string
        readonly uri?: string
        readonly fsPath?: string
        readonly metadata: ExternalClassMetadata
    }
    | {
        readonly kind: 'primitive_type'
        readonly qualifiedName: string
    }
    | {
        readonly kind: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: StaticReceiverCandidateInfo[]
    }
    | {
        readonly kind: 'not_found'
    }

export const SCOPE_TAINT_BUILTINS = new Set([...DYNAMIC_EXECUTION_BUILTINS, 'run'])

export const BUILTIN_PRIMITIVE_TYPES = new Set([
    'double', 'single', 'logical', 'char', 'string', 'cell', 'struct',
    'table', 'timetable', 'datetime', 'duration', 'calendarduration',
    'categorical', 'function_handle', 'int8', 'uint8', 'int16', 'uint16',
    'int32', 'uint32', 'int64', 'uint64', 'numeric'
])

export function getImportAmbiguityForAlias (
    activeImports: ActiveImportsSnapshot | null | undefined,
    alias: string
): readonly string[] {
    if (activeImports == null) {
        return []
    }
    if (activeImports.hasGlobalAmbiguity !== undefined || activeImports.ambiguousAliases !== undefined) {
        const globalReasons = activeImports.hasGlobalAmbiguity === true
            ? (activeImports.globalAmbiguityReasons ?? activeImports.ambiguityReasons)
            : []
        const aliasReasons = activeImports.ambiguousAliases?.get(alias) ?? []
        if (globalReasons.length === 0) {
            return aliasReasons
        }
        if (aliasReasons.length === 0) {
            return globalReasons
        }
        return [...globalReasons, ...aliasReasons]
    }
    return activeImports.isAmbiguous ? activeImports.ambiguityReasons : []
}

export function findFunctionHeaderEndOffset (
    sourceIndex: SourceIndex,
    scope: MatlabFunctionScopeInfo
): number {
    const text = sourceIndex.text
    const nameEnd = sourceIndex.positionToOffset(scope.declarationNameId.range.end)
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, nameEnd)
    if (!wsAfterName.unterminatedContinuation && text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (afterParen >= 0) {
            return afterParen
        }
    }
    return nameEnd
}

export function getRootBodyAssignments (
    varName: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): readonly Identifier[] {
    const varInfo = scope.variables.get(varName)
    if (varInfo == null) {
        return []
    }
    const headerEndOffset = (scope instanceof MatlabFunctionScopeInfo && sourceIndex != null)
        ? findFunctionHeaderEndOffset(sourceIndex, scope)
        : null
    return varInfo.definitions.filter(def => {
        if (def.components.length !== 1) {
            return false
        }
        if (scope instanceof MatlabFunctionScopeInfo) {
            if (headerEndOffset != null && sourceIndex != null) {
                if (sourceIndex.positionToOffset(def.range.start) < headerEndOffset) {
                    return false
                }
            } else if (def.range.start.line === scope.range.start.line) {
                return false
            }
            if (scope.argumentsBlocks.some(b => isPositionWithinRange(def.range.start, b))) {
                return false
            }
        }
        return true
    })
}

export function hasRootBodyAssignment (
    varName: string,
    scope: MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): boolean {
    return getRootBodyAssignments(varName, scope, sourceIndex).length > 0
}

export function hasNestedMutationOfVar (fnScope: MatlabFunctionScopeInfo, varName: string): boolean {
    for (const nestedInfo of fnScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        const nestedVar = nestedScope.variables.get(varName)
        if (nestedVar != null && nestedVar.definitions.length > 0) {
            return true
        }
        if (hasNestedMutationOfVar(nestedScope, varName)) {
            return true
        }
    }
    return false
}

export function hasScopeDynamicTaint (scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): boolean {
    for (const builtinName of SCOPE_TAINT_BUILTINS) {
        if (scope.functionOrUnboundReferences.has(builtinName)) {
            return true
        }
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        for (const nested of scope.functionScopes.values()) {
            if (nested.functionScopeInfo != null && hasScopeDynamicTaint(nested.functionScopeInfo)) {
                return true
            }
        }
    }
    return false
}

export function getOwnOrInheritedVariableScope (
    varName: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null
): MatlabGlobalScopeInfo | MatlabFunctionScopeInfo {
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return ctx.scope
    }
    let owner: MatlabFunctionScopeInfo = ctx.scope
    for (let i = ctx.parentFunctionScopes.length - 1; i >= 0; i--) {
        if (functionScopeHasShadowingDeclaration(owner, varName, true)) {
            break
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, owner).has(varName)) {
            break
        }
        const parentScope = ctx.parentFunctionScopes[i]
        if (
            parentScope.variables.has(varName) ||
            parentScope.inputArgs.has(varName) ||
            parentScope.outputArgs.has(varName) ||
            parentScope.globals.has(varName)
        ) {
            owner = parentScope
        }
    }
    return owner
}

/**
 * Extracts a single unambiguous local constructor RHS class expression if `varName`
 * is assigned exactly once as a root variable (`varName = ClassName(...)` or `varName = ClassName;`)
 * in `scope`, with no nested mutations, no parameter/global/persistent binding, and no `eval`/`run` taint.
 */
export function extractSingleAssignmentConstructorExpr (
    varName: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): { expr: string, sitePosition: Position } | null {
    if (sourceIndex == null) {
        return null
    }
    if (hasScopeDynamicTaint(scope)) {
        return null
    }
    if (scope.globals.has(varName)) {
        return null
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        if (scope.inputArgs.has(varName)) {
            return null
        }
        if (parsePersistentDeclarations(sourceIndex, scope).has(varName)) {
            return null
        }
        if (hasNestedMutationOfVar(scope, varName)) {
            return null
        }
    }

    const varInfo = scope.variables.get(varName)
    if (varInfo == null) {
        return null
    }

    const rootDefs = getRootBodyAssignments(varName, scope, sourceIndex)
    if (rootDefs.length !== 1) {
        return null
    }

    const singleDef = rootDefs[0]
    const text = sourceIndex.text
    const defStart = sourceIndex.positionToOffset(singleDef.range.start)
    const defEnd = sourceIndex.positionToOffset(singleDef.range.end)

    let prev = defStart - 1
    while (prev >= 0 && (text[prev] === ' ' || text[prev] === '\t')) {
        prev -= 1
    }
    if (prev >= 0 && (text[prev] === '[' || text[prev] === ',')) {
        return null
    }

    const wsEq = skipHorizontalWhitespaceAndContinuations(text, defEnd)
    if (wsEq.unterminatedContinuation || text[wsEq.offset] !== '=' || text[wsEq.offset + 1] === '=') {
        return null
    }

    const wsRhs = skipHorizontalWhitespaceAndContinuations(text, wsEq.offset + 1)
    if (wsRhs.unterminatedContinuation) {
        return null
    }

    const rhsDotted = readDottedIdentifierAt(sourceIndex, wsRhs.offset, { mode: 'prefix' })
    if (rhsDotted == null) {
        return null
    }

    let afterRhs = rhsDotted.endOffset
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, afterRhs)
    if (wsAfterName.unterminatedContinuation) {
        return null
    }
    if (text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (afterParen < 0) {
            return null
        }
        afterRhs = afterParen
    } else {
        afterRhs = wsAfterName.offset
    }

    const wsTerm = skipHorizontalWhitespaceAndContinuations(text, afterRhs)
    if (wsTerm.unterminatedContinuation) {
        return null
    }
    const termCh = text[wsTerm.offset]
    if (
        wsTerm.offset < text.length &&
        termCh !== ';' &&
        termCh !== ',' &&
        termCh !== '\n' &&
        termCh !== '%'
    ) {
        return null
    }

    const rhsFirst = rhsDotted.components[0].name
    if (
        scope.variables.has(rhsFirst) ||
        scope.globals.has(rhsFirst) ||
        (scope instanceof MatlabFunctionScopeInfo && (scope.inputArgs.has(rhsFirst) || scope.outputArgs.has(rhsFirst)))
    ) {
        return null
    }

    return {
        expr: rhsDotted.qualifiedName,
        sitePosition: singleDef.range.start
    }
}

async function isDirectoryPath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isDirectory()
    } catch {
        return false
    }
}

async function isFilePath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isFile()
    } catch {
        return false
    }
}

export interface ClassNameResolutionDeps {
    readonly fileInfoIndex: FileInfoIndex
    readonly trackedView?: TrackedFileInfoView
    readonly pathResolver: PathResolver
    readonly documentManager?: TextDocuments<TextDocument>
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly pathEpoch: number
    readonly isUriInWorkspace: (uri: string) => boolean
    readonly ensureFileIndexed?: (uri: string) => Promise<Readonly<FileIndexEntry> | undefined>
    readonly resolvePrivateFile?: (name: string, contextUri: string) => Promise<string | null>
    readonly resolveExpressionFile?: (
        expr: string,
        contextUri: string
    ) => Promise<PathResolutionResult | { status: 'directory', fsPath: string }>
}

async function defaultResolvePrivateFile (name: string, contextUri: string): Promise<string | null> {
    const ctxFs = tryGetNormalizedFsPath(contextUri)
    if (ctxFs == null) {
        return null
    }
    const dir = dirnameNormalizedPath(ctxFs)
    const candidateFs = joinNormalizedPath(joinNormalizedPath(dir, 'private'), `${name}.m`)
    if (await isFilePath(candidateFs)) {
        return toCanonicalFileUri(candidateFs)
    }
    return null
}

async function defaultResolveExpressionFile (
    expr: string,
    contextUri: string,
    pathResolver: PathResolver
): Promise<PathResolutionResult | { status: 'directory', fsPath: string }> {
    const res = await pathResolver.resolvePathDetailed(expr, contextUri, '')
    if (res.status === 'error') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            `PathResolver failed while resolving "${expr}": ${res.message}`
        )
    }
    if (res.status !== 'resolved') {
        return res
    }
    if (await isDirectoryPath(res.fsPath)) {
        return { status: 'directory', fsPath: res.fsPath }
    }
    return res
}

/**
 * Resolves a MATLAB class name (bare, package-qualified, or imported) to a workspace class,
 * external MATLAB/toolbox class, ambiguous wildcard-import set, or `not_found`.
 */
export async function resolveClassByName (
    rawClassName: string,
    contextUri: string,
    activeImports: ActiveImportsSnapshot | undefined,
    deps: ClassNameResolutionDeps
): Promise<ResolvedClassHandle> {
    if (BUILTIN_PRIMITIVE_TYPES.has(rawClassName.toLowerCase())) {
        return {
            kind: 'primitive_type',
            qualifiedName: rawClassName
        }
    }
    const rawParts = rawClassName.split('.')
    const aliasAmbiguityReasons = getImportAmbiguityForAlias(activeImports, rawParts[0])
    if (aliasAmbiguityReasons.length > 0) {
        return {
            kind: 'ambiguous',
            ambiguityCodes: ['import_scope'],
            candidates: []
        }
    }

    const ensureEntry = async (uri: string): Promise<Readonly<FileIndexEntry> | undefined> => {
        if (deps.ensureFileIndexed != null) {
            const indexed = await deps.ensureFileIndexed(uri)
            return deps.trackedView != null ? deps.trackedView.getEntry(uri) : indexed
        }
        return deps.trackedView != null ? deps.trackedView.getEntry(uri) : deps.fileInfoIndex.getEntry(uri)
    }
    const resolvePriv = deps.resolvePrivateFile ?? defaultResolvePrivateFile
    const resolveExpr = deps.resolveExpressionFile ?? (async (expr: string, ctxUri: string) =>
        await defaultResolveExpressionFile(expr, ctxUri, deps.pathResolver))

    const tryResolveSingleClassExpr = async (expr: string): Promise<Exclude<ResolvedClassHandle, { kind: 'ambiguous' }>> => {
        if (!expr.includes('.')) {
            const privateUri = await resolvePriv(expr, contextUri)
            if (privateUri != null && deps.isUriInWorkspace(privateUri)) {
                const entry = await ensureEntry(privateUri)
                const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
                const classScope = ci?.globalScopeInfo.classScope
                const classdefInfo = classScope?.classdefInfo
                if (ci != null && classScope != null && classdefInfo != null) {
                    const pkg = ci.package
                    const qName = pkg.length > 0 ? `${pkg}.${classdefInfo.declarationNameId.name}` : classdefInfo.declarationNameId.name
                    return {
                        kind: 'workspace_class',
                        canonicalKey: canonicalFileKey(ci.uri),
                        uri: ci.uri,
                        qualifiedName: qName,
                        codeInfo: ci,
                        classInfo: classScope,
                        classdefInfo,
                        sourceIndex: SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
                    }
                }
                return { kind: 'not_found' }
            }
        }

        const pathRes = await resolveExpr(expr, contextUri)
        if (pathRes.status === 'resolved') {
            if (deps.isUriInWorkspace(pathRes.uri)) {
                if (!FileNameUtils.isMFile(pathRes.fsPath)) {
                    return { kind: 'not_found' }
                }
                const entry = await ensureEntry(pathRes.uri)
                const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
                const classScope = ci?.globalScopeInfo.classScope
                const classdefInfo = classScope?.classdefInfo
                if (ci != null && classScope != null && classdefInfo != null) {
                    const pkg = ci.package
                    const qName = pkg.length > 0 ? `${pkg}.${classdefInfo.declarationNameId.name}` : classdefInfo.declarationNameId.name
                    return {
                        kind: 'workspace_class',
                        canonicalKey: canonicalFileKey(ci.uri),
                        uri: ci.uri,
                        qualifiedName: qName,
                        codeInfo: ci,
                        classInfo: classScope,
                        classdefInfo,
                        sourceIndex: SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
                    }
                }
                return { kind: 'not_found' }
            }

            if (deps.externalMetadataProvider != null) {
                const metaRes = await deps.externalMetadataProvider.getMetadata(expr, deps.pathEpoch)
                if (metaRes.status === 'ok') {
                    return {
                        kind: 'external_class',
                        qualifiedName: metaRes.metadata.name,
                        uri: toCanonicalFileUri(pathRes.uri),
                        fsPath: pathRes.fsPath,
                        metadata: metaRes.metadata
                    }
                }
            }
            return { kind: 'not_found' }
        }

        if (deps.externalMetadataProvider != null) {
            const metaRes = await deps.externalMetadataProvider.getMetadata(expr, deps.pathEpoch)
            if (metaRes.status === 'ok') {
                return {
                    kind: 'external_class',
                    qualifiedName: metaRes.metadata.name,
                    metadata: metaRes.metadata
                }
            }
        }

        return { kind: 'not_found' }
    }

    if (activeImports != null) {
        const exact = activeImports.exactByAlias.get(rawParts[0])
        if (exact != null) {
            const expanded = rawParts.length > 1 ? `${exact}.${rawParts.slice(1).join('.')}` : exact
            return await tryResolveSingleClassExpr(expanded)
        }

        if (activeImports.wildcardPrefixes.length > 0) {
            const wildcardHits: Array<{
                handle: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }>
                label: string
            }> = []
            const seenHitKeys = new Set<string>()
            for (const prefix of activeImports.wildcardPrefixes) {
                const cand = `${prefix}.${rawClassName}`
                const hit = await tryResolveSingleClassExpr(cand)
                if (hit.kind === 'workspace_class' || hit.kind === 'external_class') {
                    const hitKey = hit.kind === 'workspace_class'
                        ? hit.canonicalKey
                        : `ext:${externalTargetKey(
                            hit.uri != null
                                ? createFileExternalTarget(hit.qualifiedName, 'class', hit.uri)
                                : createMetadataExternalTarget(hit.qualifiedName, 'class')
                        )}`
                    if (!seenHitKeys.has(hitKey)) {
                        seenHitKeys.add(hitKey)
                        wildcardHits.push({ handle: hit, label: cand })
                    }
                }
            }
            if (wildcardHits.length === 1) {
                return wildcardHits[0].handle
            }
            if (wildcardHits.length > 1) {
                return {
                    kind: 'ambiguous',
                    ambiguityCodes: ['wildcard_import'],
                    candidates: wildcardHits.map(({ handle: h, label }): StaticReceiverCandidateInfo => {
                        if (h.kind === 'workspace_class') {
                            return {
                                kind: 'local',
                                label,
                                uri: h.uri,
                                range: h.classdefInfo.declarationNameId.range
                            }
                        }
                        return {
                            kind: 'external',
                            label,
                            externalTarget: h.uri != null
                                ? createFileExternalTarget(h.qualifiedName, 'class', h.uri)
                                : createMetadataExternalTarget(h.qualifiedName, 'class')
                        }
                    })
                }
            }
        }
    }

    return await tryResolveSingleClassExpr(rawClassName)
}

/**
 * Resolves the declared `arguments (Output)` return class of a strictly monomorphic
 * call expression (`localFn(...)`, `privateFn(...)`, `pkg.factory(...)`, or
 * `ClassName.staticFactory(...)`), honoring MATLAB's exact name-resolution precedence:
 *   nested -> local -> private -> class constructor -> static method / workspace function.
 */
async function resolveMonomorphicCallReturnClass (
    rawExpr: string,
    ownerScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    ownerCtx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    canonicalUri: string,
    sourceIndex: SourceIndex | null,
    ownedScopes: readonly ScopedVisitContext[],
    deps: ClassNameResolutionDeps
): Promise<ResolvedClassHandle> {
    const activeImports = ownerCtx.importTable.getScopeImports()

    const ensureEntry = async (uri: string): Promise<Readonly<FileIndexEntry> | undefined> => {
        if (deps.ensureFileIndexed != null) {
            const indexed = await deps.ensureFileIndexed(uri)
            return deps.trackedView != null ? deps.trackedView.getEntry(uri) : indexed
        }
        return deps.trackedView != null ? deps.trackedView.getEntry(uri) : deps.fileInfoIndex.getEntry(uri)
    }
    const resolvePriv = deps.resolvePrivateFile ?? defaultResolvePrivateFile
    const resolveExpr = deps.resolveExpressionFile ?? (async (expr: string, ctxUri: string) =>
        await defaultResolveExpressionFile(expr, ctxUri, deps.pathResolver))

    const resolveOutputTypeOfFn = async (
        calleeFn: MatlabFunctionScopeInfo,
        calleeUri: string,
        calleeCodeInfo: MatlabCodeInfo,
        calleeSource: SourceIndex | null,
        calleeImports?: ActiveImportsSnapshot
    ): Promise<ResolvedClassHandle> => {
        if (calleeSource == null) {
            return { kind: 'not_found' }
        }
        const declaredOutputType = getPrimaryArgumentsOutputType(calleeSource, calleeFn)
        if (declaredOutputType == null) {
            return { kind: 'not_found' }
        }
        let imports = calleeImports
        if (imports == null) {
            const calleeScopes = collectOwnedScopes(calleeCodeInfo, calleeSource)
            const matchedScope = calleeScopes.find(s => s.scope === calleeFn)
            imports = matchedScope?.importTable.getScopeImports()
        }
        return await resolveClassByName(declaredOutputType, calleeUri, imports, deps)
    }

    // 1. Nested & local functions inside the caller's own file take precedence over path symbols
    if (!rawExpr.includes('.')) {
        const searchScopes: Array<MatlabFunctionScopeInfo | MatlabGlobalScopeInfo> = [
            ownerScope,
            ...[...ownerCtx.parentFunctionScopes].reverse()
        ]
        for (const sc of searchScopes) {
            const nested = sc.functionScopes.get(rawExpr)
            if (nested?.functionScopeInfo != null) {
                const nestedCtx = ownedScopes.find(s => s.scope === nested.functionScopeInfo)
                return await resolveOutputTypeOfFn(
                    nested.functionScopeInfo,
                    canonicalUri,
                    codeInfo,
                    sourceIndex,
                    nestedCtx?.importTable.getScopeImports()
                )
            }
        }
        const localFn = codeInfo.globalScopeInfo.functionScopes.get(rawExpr)
        if (localFn?.functionScopeInfo != null && !localFn.isPublic) {
            const localCtx = ownedScopes.find(s => s.scope === localFn.functionScopeInfo)
            return await resolveOutputTypeOfFn(
                localFn.functionScopeInfo,
                canonicalUri,
                codeInfo,
                sourceIndex,
                localCtx?.importTable.getScopeImports()
            )
        }

        // 2. Private folder function/class (`private/<name>.m`) takes precedence over path classes
        const privateUri = await resolvePriv(rawExpr, canonicalUri)
        if (privateUri != null && deps.isUriInWorkspace(privateUri)) {
            const entry = await ensureEntry(privateUri)
            const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
            if (ci != null) {
                const classScope = ci.globalScopeInfo.classScope
                const classdefInfo = classScope?.classdefInfo
                if (classScope != null && classdefInfo != null) {
                    const pkg = ci.package
                    const qName = pkg.length > 0 ? `${pkg}.${classdefInfo.declarationNameId.name}` : classdefInfo.declarationNameId.name
                    return {
                        kind: 'workspace_class',
                        canonicalKey: canonicalFileKey(ci.uri),
                        uri: ci.uri,
                        qualifiedName: qName,
                        codeInfo: ci,
                        classInfo: classScope,
                        classdefInfo,
                        sourceIndex: SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
                    }
                }
                const privFn = ci.globalScopeInfo.functionScopes.get(rawExpr)
                if (privFn?.functionScopeInfo != null) {
                    return await resolveOutputTypeOfFn(
                        privFn.functionScopeInfo,
                        ci.uri,
                        ci,
                        SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
                    )
                }
            }
            return { kind: 'not_found' }
        }
    }

    // 3. Direct class constructor / primitive type
    const classHit = await resolveClassByName(rawExpr, canonicalUri, activeImports, deps)
    if (classHit.kind !== 'not_found') {
        return classHit
    }

    // Check import ambiguity before attempting monomorphic workspace function / static method resolution
    const rawParts = rawExpr.split('.')
    if (getImportAmbiguityForAlias(activeImports, rawParts[0]).length > 0) {
        return {
            kind: 'ambiguous',
            ambiguityCodes: ['import_scope'],
            candidates: []
        }
    }

    // 4a. Strictly monomorphic static method `ClassName.staticFactory(...)`
    if (rawParts.length >= 2) {
        const classExpr = rawParts.slice(0, -1).join('.')
        const memberName = rawParts[rawParts.length - 1]
        const ownerCls = await resolveClassByName(classExpr, canonicalUri, activeImports, deps)
        if (ownerCls.kind === 'workspace_class') {
            const methodInfo = ownerCls.classInfo.functionScopes.get(memberName)
            if (methodInfo?.isStaticMethod === true && methodInfo.functionScopeInfo != null) {
                const methodUri = getScopeUri(methodInfo.functionScopeInfo.parentScope)
                if (canonicalFileKey(methodUri) === ownerCls.canonicalKey) {
                    return await resolveOutputTypeOfFn(
                        methodInfo.functionScopeInfo,
                        ownerCls.uri,
                        ownerCls.codeInfo,
                        ownerCls.sourceIndex
                    )
                }
                if (deps.isUriInWorkspace(methodUri)) {
                    const extEntry = await ensureEntry(methodUri)
                    const extCi = extEntry?.status === 'ok' ? extEntry.codeInfo : undefined
                    if (extCi != null) {
                        return await resolveOutputTypeOfFn(
                            methodInfo.functionScopeInfo,
                            extCi.uri,
                            extCi,
                            SourceIndex.forEntry(extEntry, deps.documentManager, deps.trackedView)
                        )
                    }
                }
            }
            return { kind: 'not_found' }
        }
    }

    // 4b. Monomorphic workspace public / package function via imports & path resolution
    const tryResolveWorkspaceFn = async (
        expr: string
    ): Promise<{ canonicalKey: string, uri: string, codeInfo: MatlabCodeInfo, fnScope: MatlabFunctionScopeInfo, sourceIndex: SourceIndex | null } | null> => {
        const pathRes = await resolveExpr(expr, canonicalUri)
        if (pathRes.status !== 'resolved' || !deps.isUriInWorkspace(pathRes.uri) || !FileNameUtils.isMFile(pathRes.fsPath)) {
            return null
        }
        const entry = await ensureEntry(pathRes.uri)
        const ci = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (ci == null || ci.globalScopeInfo.classScope != null) {
            return null
        }
        const shortName = expr.includes('.') ? expr.slice(expr.lastIndexOf('.') + 1) : expr
        const fnInfo = ci.globalScopeInfo.functionScopes.get(shortName)
        if (fnInfo?.isPublic !== true || fnInfo.functionScopeInfo == null) {
            return null
        }
        return {
            canonicalKey: canonicalFileKey(ci.uri),
            uri: ci.uri,
            codeInfo: ci,
            fnScope: fnInfo.functionScopeInfo,
            sourceIndex: SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        }
    }

    const exact = activeImports?.exactByAlias.get(rawParts[0])
    if (exact != null) {
        const expanded = rawParts.length > 1 ? `${exact}.${rawParts.slice(1).join('.')}` : exact
        const hit = await tryResolveWorkspaceFn(expanded)
        if (hit != null) {
            return await resolveOutputTypeOfFn(hit.fnScope, hit.uri, hit.codeInfo, hit.sourceIndex)
        }
        return { kind: 'not_found' }
    }

    if (activeImports != null && activeImports.wildcardPrefixes.length > 0) {
        const wildcardFnHits = new Map<string, NonNullable<Awaited<ReturnType<typeof tryResolveWorkspaceFn>>>>()
        for (const prefix of activeImports.wildcardPrefixes) {
            const hit = await tryResolveWorkspaceFn(`${prefix}.${rawExpr}`)
            if (hit != null) {
                wildcardFnHits.set(hit.canonicalKey, hit)
            }
        }
        if (wildcardFnHits.size > 1) {
            return {
                kind: 'ambiguous',
                ambiguityCodes: ['wildcard_import'],
                candidates: Array.from(wildcardFnHits.values()).map(h => ({
                    kind: 'local' as const,
                    label: h.fnScope.declarationNameId.name,
                    uri: h.uri,
                    range: h.fnScope.declarationNameId.range
                }))
            }
        }
        if (wildcardFnHits.size === 1) {
            const only = Array.from(wildcardFnHits.values())[0]
            if (only != null) {
                return await resolveOutputTypeOfFn(only.fnScope, only.uri, only.codeInfo, only.sourceIndex)
            }
        }
    }

    const bareHit = await tryResolveWorkspaceFn(rawExpr)
    if (bareHit != null) {
        return await resolveOutputTypeOfFn(bareHit.fnScope, bareHit.uri, bareHit.codeInfo, bareHit.sourceIndex)
    }

    return { kind: 'not_found' }
}

/**
 * Resolves the static receiver class of `varName` in `ctx` from:
 * 1. Self-receiver (`obj` in non-static classdef method or constructor, untainted & unassigned)
 * 2. Explicit `arguments` block type declaration
 * 3. Untainted single-assignment local constructor (`obj = MyClass(...)`) or monomorphic
 *    workspace function / static factory declaring an `arguments (Output)` class type
 */
export async function resolveStaticReceiverClass (
    varName: string,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    canonicalUri: string,
    sourceIndex: SourceIndex | null,
    ownedScopes: readonly ScopedVisitContext[],
    deps: ClassNameResolutionDeps
): Promise<ResolvedClassHandle> {
    const ownerScope = getOwnOrInheritedVariableScope(varName, ctx, sourceIndex)

    if (ownerScope instanceof MatlabFunctionScopeInfo) {
        const selfName = getDirectPresumedClassInstanceName(ownerScope)
        if (
            selfName != null &&
            selfName === varName &&
            codeInfo.associatedClassInfo?.classdefInfo != null &&
            !hasScopeDynamicTaint(ownerScope) &&
            !hasNestedMutationOfVar(ownerScope, varName) &&
            !hasRootBodyAssignment(varName, ownerScope, sourceIndex)
        ) {
            const assocClassdef = codeInfo.associatedClassInfo.classdefInfo
            const assocUri = assocClassdef.parentScope.codeInfo.uri
            const assocEntry = deps.trackedView != null
                ? deps.trackedView.getEntry(assocUri)
                : deps.fileInfoIndex.getEntry(assocUri)
            const pkg = assocClassdef.parentScope.codeInfo.package
            const qName = pkg.length > 0 ? `${pkg}.${assocClassdef.declarationNameId.name}` : assocClassdef.declarationNameId.name
            return {
                kind: 'workspace_class',
                canonicalKey: canonicalFileKey(assocUri),
                uri: assocUri,
                qualifiedName: qName,
                codeInfo: assocClassdef.parentScope.codeInfo,
                classInfo: codeInfo.associatedClassInfo,
                classdefInfo: assocClassdef,
                sourceIndex: SourceIndex.forEntry(assocEntry, deps.documentManager, deps.trackedView)
            }
        }

        if (sourceIndex != null && !hasScopeDynamicTaint(ownerScope)) {
            const argTypes = parseArgumentsBlockTypes(sourceIndex, ownerScope)
            const declaredType = argTypes.get(varName)
            if (declaredType != null) {
                const ownerCtx = ownedScopes.find(s => s.scope === ownerScope) ?? ctx
                return await resolveClassByName(declaredType, canonicalUri, ownerCtx.importTable.getScopeImports(), deps)
            }
        }
    }

    const ctorAssign = extractSingleAssignmentConstructorExpr(varName, ownerScope, sourceIndex)
    if (ctorAssign != null) {
        const ownerCtx = ownedScopes.find(s => s.scope === ownerScope) ?? ctx
        return await resolveMonomorphicCallReturnClass(
            ctorAssign.expr,
            ownerScope,
            ownerCtx,
            codeInfo,
            canonicalUri,
            sourceIndex,
            ownedScopes,
            deps
        )
    }

    return { kind: 'not_found' }
}
