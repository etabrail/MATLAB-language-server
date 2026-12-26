// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    ConditionalBlockInfo,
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
    findFunctionHeaderEndOffset,
    functionScopeHasShadowingDeclaration,
    getDirectPresumedClassInstanceName,
    getScopeUri,
    hasSingleExplicitParameter,
    isExplicitFirstParameter,
    parsePersistentDeclarations,
    readDottedIdentifierAt,
    ScopedVisitContext,
    skipBalancedDelimited,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex
} from './MatlabSourceRecovery'
import { BUILTIN_PRIMITIVE_TYPES, DYNAMIC_EXECUTION_BUILTINS, getPrimaryArgumentsOutputType, isPositionInsideAnyConditional, parseArgumentsBlockTypes } from './DynamicDispatchAnalyzer'
import PathResolver from '../providers/navigation/PathResolver'
import { ExpressionFileResolution, isRegularFilePath, resolveExpressionFileOnly } from './ExpressionFileResolver'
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

export const SCOPE_TAINT_BUILTINS = new Set([...DYNAMIC_EXECUTION_BUILTINS, 'run', 'load'])

export { BUILTIN_PRIMITIVE_TYPES, findFunctionHeaderEndOffset }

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

export function hasNestedReferenceOfVar (fnScope: MatlabFunctionScopeInfo, varName: string): boolean {
    for (const nestedInfo of fnScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (nestedScope.variables.has(varName)) {
            return true
        }
        if (hasNestedReferenceOfVar(nestedScope, varName)) {
            return true
        }
    }
    return false
}

export function isNestedScopeShadowingVar (fnScope: MatlabFunctionScopeInfo, varName: string): boolean {
    return functionScopeHasShadowingDeclaration(fnScope, varName, true)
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
        const parentHasPersistent = sourceIndex != null && parsePersistentDeclarations(sourceIndex, parentScope).has(varName)
        if (
            parentScope.variables.has(varName) ||
            parentScope.inputArgs.has(varName) ||
            parentScope.outputArgs.has(varName) ||
            parentScope.globals.has(varName) ||
            parentHasPersistent
        ) {
            owner = parentScope
            if (parentHasPersistent) {
                break
            }
        }
    }
    return owner
}

/**
 * Returns true iff the argument list inside `text[openParenOffset .. closeAfterOffset - 1]`
 * contains zero arguments or strictly non-object primitive literals (numeric, char, string, `[]`),
 * guaranteeing MATLAB cannot dispatch a bare call via an object method on an argument.
 */
function isProvablyNonObjectLiteralArgList (text: string, openParenOffset: number, closeAfterOffset: number): boolean {
    const inner = text.slice(openParenOffset + 1, closeAfterOffset - 1).trim()
    if (inner.length === 0) {
        return true
    }
    // Split top-level comma-separated args and verify each is a plain numeric/string/char/empty literal
    const args: string[] = []
    let cur = ''
    let depth = 0
    let inSingle = false
    let inDouble = false
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i]
        if (inDouble) {
            cur += ch
            if (ch === '"') {
                if (i + 1 < inner.length && inner[i + 1] === '"') {
                    cur += '"'
                    i += 1
                    continue
                }
                inDouble = false
            }
            continue
        }
        if (inSingle) {
            cur += ch
            if (ch === '\'') {
                if (i + 1 < inner.length && inner[i + 1] === '\'') {
                    cur += '\''
                    i += 1
                    continue
                }
                inSingle = false
            }
            continue
        }
        if (ch === '"') {
            inDouble = true
            cur += ch
        } else if (ch === '\'') {
            inSingle = true
            cur += ch
        } else if (ch === '(' || ch === '[' || ch === '{') {
            depth += 1
            cur += ch
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth -= 1
            cur += ch
        } else if (ch === ',' && depth === 0) {
            args.push(cur.trim())
            cur = ''
        } else {
            cur += ch
        }
    }
    if (inSingle || inDouble || depth !== 0) {
        return false
    }
    args.push(cur.trim())
    const numRe = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?[iIjJ]?$/
    return args.every(arg => {
        if (arg.length === 0) return false
        if (arg === '[]') return true
        if (numRe.test(arg)) return true
        if (arg.length >= 2 && arg.startsWith('"') && arg.endsWith('"') && !arg.slice(1, -1).replace(/""/g, '').includes('"')) return true
        if (arg.length >= 2 && arg.startsWith('\'') && arg.endsWith('\'') && !arg.slice(1, -1).replace(/''/g, '').includes('\'')) return true
        return false
    })
}

/**
 * Extracts a single unambiguous local constructor RHS class expression if `varName`
 * is assigned exactly once as a root variable (`varName = ClassName(...)` or `varName = ClassName;`)
 * in a function `scope`, with no nested mutations, no parameter/global/persistent binding,
 * no enclosing shadowing, and no `eval`/`run`/`load` taint.
 */
export function extractSingleAssignmentConstructorExpr (
    varName: string,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[] = [],
    conditionalBlocks: readonly ConditionalBlockInfo[] = []
): { expr: string, sitePosition: Position, isNonObjectCallArgs: boolean } | null {
    if (sourceIndex == null) {
        return null
    }
    // Scripts have no static dominance guarantee against pre-existing caller workspace bindings
    if (!(scope instanceof MatlabFunctionScopeInfo)) {
        return null
    }
    if (hasScopeDynamicTaint(scope)) {
        return null
    }
    for (const parent of parentFunctionScopes) {
        if (hasScopeDynamicTaint(parent)) {
            return null
        }
    }
    if (scope.globals.has(varName)) {
        return null
    }
    if (scope.inputArgs.has(varName)) {
        return null
    }
    if (parsePersistentDeclarations(sourceIndex, scope).has(varName)) {
        return null
    }
    if (hasNestedMutationOfVar(scope, varName)) {
        return null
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
    if (
        conditionalBlocks.length > 0 &&
        varInfo.definitions.some(def => def.components.length > 1) &&
        isPositionInsideAnyConditional(singleDef.range.start, conditionalBlocks)
    ) {
        return null
    }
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
    let isNonObjectCallArgs = true
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, afterRhs)
    if (wsAfterName.unterminatedContinuation) {
        return null
    }
    if (text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (afterParen < 0) {
            return null
        }
        isNonObjectCallArgs = isProvablyNonObjectLiteralArgList(text, wsAfterName.offset, afterParen)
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
    const allEnclosingScopes: readonly MatlabFunctionScopeInfo[] = [scope, ...parentFunctionScopes]
    for (const sc of allEnclosingScopes) {
        if (
            sc.variables.has(rhsFirst) ||
            sc.globals.has(rhsFirst) ||
            sc.inputArgs.has(rhsFirst) ||
            sc.outputArgs.has(rhsFirst) ||
            parsePersistentDeclarations(sourceIndex, sc).has(rhsFirst)
        ) {
            return null
        }
    }

    return {
        expr: rhsDotted.qualifiedName,
        sitePosition: singleDef.range.start,
        isNonObjectCallArgs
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
    readonly inheritNestedImports?: boolean
    /**
     * When `true` (required for closed-world elimination in `CrossFileReferenceEngine` and
     * `FieldPathEngine`), Branch 1 self-receiver inference requires a single formal parameter
     * (`hasSingleExplicitParameter`) because multi-argument methods can dispatch on arg 2+.
     * When `false` / omitted (navigation / go-to-definition / outgoing calls), any explicit
     * non-`~` first parameter (`isExplicitFirstParameter`) is accepted.
     */
    readonly requireSingleParamForSelfReceiver?: boolean
    readonly ensureFileIndexed?: (uri: string) => Promise<Readonly<FileIndexEntry> | undefined>
    readonly resolvePrivateFile?: (name: string, contextUri: string) => Promise<string | null>
    readonly resolveExpressionFile?: (
        expr: string,
        contextUri: string
    ) => Promise<ExpressionFileResolution>
}

async function defaultResolvePrivateFile (name: string, contextUri: string): Promise<string | null> {
    const ctxFs = tryGetNormalizedFsPath(contextUri)
    if (ctxFs == null) {
        return null
    }
    const dir = dirnameNormalizedPath(ctxFs)
    const candidateFs = joinNormalizedPath(joinNormalizedPath(dir, 'private'), `${name}.m`)
    if (await isRegularFilePath(candidateFs)) {
        return toCanonicalFileUri(candidateFs)
    }
    return null
}

async function defaultResolveExpressionFile (
    expr: string,
    contextUri: string,
    pathResolver: PathResolver
): Promise<ExpressionFileResolution> {
    const result = await resolveExpressionFileOnly(expr, contextUri, '', pathResolver)
    if (result.status === 'error') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            `PathResolver failed while resolving "${expr}": ${result.message}`
        )
    }
    return result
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

    const tryResolveSingleClassExpr = async (
        expr: string,
        checkPrivate: boolean
    ): Promise<Exclude<ResolvedClassHandle, { kind: 'ambiguous' }>> => {
        if (checkPrivate && !expr.includes('.')) {
            const privateUri = await resolvePriv(expr, contextUri)
            if (privateUri != null) {
                if (!deps.isUriInWorkspace(privateUri)) {
                    return { kind: 'not_found' }
                }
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

    // Check active imports BEFORE builtin primitive types (e.g. `import pkg.table` shadows `table`).
    if (activeImports != null) {
        const exact = activeImports.exactByAlias.get(rawParts[0])
        if (exact != null) {
            const expanded = rawParts.length > 1 ? `${exact}.${rawParts.slice(1).join('.')}` : exact
            return await tryResolveSingleClassExpr(expanded, false)
        }

        if (activeImports.wildcardPrefixes.length > 0) {
            const wildcardHits: Array<{
                handle: Extract<ResolvedClassHandle, { kind: 'workspace_class' | 'external_class' }> | null
                label: string
                key: string
            }> = []
            const seenHitKeys = new Set<string>()
            for (const prefix of activeImports.wildcardPrefixes) {
                const cand = `${prefix}.${rawClassName}`
                const rawPath = await resolveExpr(cand, contextUri)
                const hit = await tryResolveSingleClassExpr(cand, false)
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
                        wildcardHits.push({ handle: hit, label: cand, key: hitKey })
                    }
                } else if (rawPath.status === 'resolved') {
                    const hitKey = `raw:${canonicalFileKey(rawPath.uri)}`
                    if (!seenHitKeys.has(hitKey)) {
                        seenHitKeys.add(hitKey)
                        wildcardHits.push({ handle: null, label: cand, key: hitKey })
                    }
                }
            }
            if (wildcardHits.length === 1) {
                return wildcardHits[0].handle ?? { kind: 'not_found' }
            }
            if (wildcardHits.length > 1) {
                return {
                    kind: 'ambiguous',
                    ambiguityCodes: ['wildcard_import'],
                    candidates: wildcardHits.map(({ handle: h, label }): StaticReceiverCandidateInfo => {
                        if (h?.kind === 'workspace_class') {
                            return {
                                kind: 'local',
                                label,
                                uri: h.uri,
                                range: h.classdefInfo.declarationNameId.range
                            }
                        }
                        if (h?.kind === 'external_class') {
                            return {
                                kind: 'external',
                                label,
                                externalTarget: h.uri != null
                                    ? createFileExternalTarget(h.qualifiedName, 'class', h.uri)
                                    : createMetadataExternalTarget(h.qualifiedName, 'class')
                            }
                        }
                        return { kind: 'label', label }
                    })
                }
            }
        }
    }

    // Check `private/<name>.m` before builtins (a private file shadows builtin names)
    if (!rawClassName.includes('.')) {
        const privateUri = await resolvePriv(rawClassName, contextUri)
        if (privateUri != null) {
            return await tryResolveSingleClassExpr(rawClassName, true)
        }
    }

    const lowerRawClassName = rawClassName.toLowerCase()
    if (!rawClassName.includes('.') && BUILTIN_PRIMITIVE_TYPES.has(lowerRawClassName)) {
        // Workspace `.m` classes can shadow builtin primitive/datatype names, and `.m`-backed MATLAB
        // datatypes (`table`, `timetable`, `datetime`, `duration`, `calendarDuration`, `categorical`)
        // have inspectable properties and methods when external class metadata is available.
        const isDotMBackedDatatype =
            lowerRawClassName === 'table' ||
            lowerRawClassName === 'timetable' ||
            lowerRawClassName === 'datetime' ||
            lowerRawClassName === 'duration' ||
            lowerRawClassName === 'calendarduration' ||
            lowerRawClassName === 'categorical'
        const pathRes = await resolveExpr(rawClassName, contextUri)
        if (pathRes.status === 'resolved' && deps.isUriInWorkspace(pathRes.uri)) {
            return await tryResolveSingleClassExpr(rawClassName, false)
        } else if (isDotMBackedDatatype) {
            const datatypeHit = await tryResolveSingleClassExpr(rawClassName, false)
            if (datatypeHit.kind !== 'not_found') {
                return datatypeHit
            }
        }
        return {
            kind: 'primitive_type',
            qualifiedName: rawClassName
        }
    }

    return await tryResolveSingleClassExpr(rawClassName, false)
}

/**
 * Resolves the declared `arguments (Output)` return class of a strictly monomorphic
 * call expression, enforcing MATLAB R2019b+ name-resolution precedence:
 *   exact import -> nested -> local/same-file primary -> wildcard import -> private/ -> class/static/bare.
 */
async function resolveMonomorphicCallReturnClass (
    rawExpr: string,
    isNonObjectCallArgs: boolean,
    ownerScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    ownerCtx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    canonicalUri: string,
    sourceIndex: SourceIndex | null,
    ownedScopes: readonly ScopedVisitContext[],
    deps: ClassNameResolutionDeps
): Promise<ResolvedClassHandle> {
    const activeImports = ownerCtx.importTable.getScopeImports()
    const rawParts = rawExpr.split('.')
    if (getImportAmbiguityForAlias(activeImports, rawParts[0]).length > 0) {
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
            const calleeScopes = collectOwnedScopes(calleeCodeInfo, calleeSource, deps.inheritNestedImports ?? true)
            const matchedScope = calleeScopes.find(s => s.scope === calleeFn)
            imports = matchedScope?.importTable.getScopeImports()
        }
        return await resolveClassByName(declaredOutputType, calleeUri, imports, deps)
    }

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

    const resolveQualifiedSymbolExpr = async (qualifiedExpr: string): Promise<ResolvedClassHandle> => {
        // Class constructor (package-qualified or bare without re-applying imports)
        const clsHit = await resolveClassByName(qualifiedExpr, canonicalUri, undefined, deps)
        if (clsHit.kind !== 'not_found') {
            return clsHit
        }
        const parts = qualifiedExpr.split('.')
        if (parts.length >= 2) {
            // In MATLAB, package namespace function `+Class/member.m` outranks `@Class` static method `Class.member`.
            const fnHit = await tryResolveWorkspaceFn(qualifiedExpr)
            if (fnHit != null) {
                return await resolveOutputTypeOfFn(fnHit.fnScope, fnHit.uri, fnHit.codeInfo, fnHit.sourceIndex)
            }
            // Static method `ClassName.staticFactory(...)`
            const classExpr = parts.slice(0, -1).join('.')
            const memberName = parts[parts.length - 1]
            const ownerCls = await resolveClassByName(classExpr, canonicalUri, undefined, deps)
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
        return { kind: 'not_found' }
    }

    const resolveWildcardImports = async (): Promise<ResolvedClassHandle | null> => {
        if (activeImports == null || activeImports.wildcardPrefixes.length === 0) {
            return null
        }
        const wildcardHits = new Map<string, { readonly label: string, readonly resolved: ResolvedClassHandle }>()
        for (const prefix of activeImports.wildcardPrefixes) {
            const cand = `${prefix}.${rawExpr}`
            const rawPath = await resolveExpr(cand, canonicalUri)
            const resolved = await resolveQualifiedSymbolExpr(cand)
            if (resolved.kind === 'workspace_class') {
                wildcardHits.set(resolved.canonicalKey, { label: cand, resolved })
            } else if (resolved.kind === 'external_class') {
                const extKey = `ext:${externalTargetKey(
                    resolved.uri != null
                        ? createFileExternalTarget(resolved.qualifiedName, 'class', resolved.uri)
                        : createMetadataExternalTarget(resolved.qualifiedName, 'class')
                )}`
                wildcardHits.set(extKey, { label: cand, resolved })
            } else if (resolved.kind === 'primitive_type') {
                wildcardHits.set(`prim:${cand}`, { label: cand, resolved })
            } else if (resolved.kind === 'ambiguous') {
                wildcardHits.set(`amb:${cand}`, { label: cand, resolved })
            } else if (rawPath.status === 'resolved') {
                wildcardHits.set(`raw:${canonicalFileKey(rawPath.uri)}`, { label: cand, resolved: { kind: 'not_found' } })
            } else if (rawParts.length >= 2) {
                // Static method on a wildcard-imported class: check class prefix path too
                const clsPath = await resolveExpr(`${prefix}.${rawParts.slice(0, -1).join('.')}`, canonicalUri)
                if (clsPath.status === 'resolved') {
                    wildcardHits.set(`raw:${canonicalFileKey(clsPath.uri)}#${rawParts[rawParts.length - 1]}`, {
                        label: cand,
                        resolved: { kind: 'not_found' }
                    })
                }
            }
        }
        if (wildcardHits.size > 1) {
            return {
                kind: 'ambiguous',
                ambiguityCodes: ['wildcard_import'],
                candidates: Array.from(wildcardHits.values()).map(({ label, resolved }): StaticReceiverCandidateInfo => {
                    if (resolved.kind === 'workspace_class') {
                        return { kind: 'local', label, uri: resolved.uri, range: resolved.classdefInfo.declarationNameId.range }
                    }
                    if (resolved.kind === 'external_class') {
                        return {
                            kind: 'external',
                            label,
                            externalTarget: resolved.uri != null
                                ? createFileExternalTarget(resolved.qualifiedName, 'class', resolved.uri)
                                : createMetadataExternalTarget(resolved.qualifiedName, 'class')
                        }
                    }
                    return { kind: 'label', label }
                })
            }
        }
        if (wildcardHits.size === 1) {
            const only = Array.from(wildcardHits.values())[0]
            return only != null ? only.resolved : { kind: 'not_found' }
        }
        return null
    }

    const inheritNestedImports = deps.inheritNestedImports ?? true
    const searchScopes: Array<MatlabFunctionScopeInfo | MatlabGlobalScopeInfo> = [
        ownerScope,
        ...[...ownerCtx.parentFunctionScopes].reverse()
    ]

    // In R2019b+, walk enclosing frames innermost-first so a direct nested function inside an
    // inner frame outranks an exact `import` inherited from an enclosing outer frame.
    if (inheritNestedImports && !rawExpr.includes('.') && ownerScope instanceof MatlabFunctionScopeInfo) {
        const frameScopes: MatlabFunctionScopeInfo[] = [
            ownerScope,
            ...[...ownerCtx.parentFunctionScopes].reverse()
        ]
        for (const frameScope of frameScopes) {
            const frameCtx = ownedScopes.find(s => s.scope === frameScope)
            const frameExact = frameCtx?.importTable.getOwnExactByAlias().get(rawParts[0])
            if (frameExact != null) {
                return await resolveQualifiedSymbolExpr(frameExact)
            }
            const directNested = frameScope.functionScopes.get(rawExpr)
            if (directNested?.functionScopeInfo != null) {
                const nestedCtx = ownedScopes.find(s => s.scope === directNested.functionScopeInfo)
                return await resolveOutputTypeOfFn(
                    directNested.functionScopeInfo,
                    canonicalUri,
                    codeInfo,
                    sourceIndex,
                    nestedCtx?.importTable.getScopeImports()
                )
            }
        }
    }

    // Step 2: Exact `import pkg.Sym`
    const exact = activeImports?.exactByAlias.get(rawParts[0])
    if (exact != null) {
        const expanded = rawParts.length > 1 ? `${exact}.${rawParts.slice(1).join('.')}` : exact
        return await resolveQualifiedSymbolExpr(expanded)
    }

    // Pre-R2019b: wildcard imports outrank nested and local functions
    if (!inheritNestedImports) {
        const preR19bWildcard = await resolveWildcardImports()
        if (preR19bWildcard != null) {
            return preR19bWildcard
        }
    }

    // Step 3 & 4: Nested functions, then local / same-file primary functions
    if (!rawExpr.includes('.')) {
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
        if (localFn?.functionScopeInfo != null && !localFn.isMethod) {
            if (localFn.isPublic) {
                // Inside a packaged file (`+pkg/foo.m`), bare `foo(...)` does not call the same-file
                // primary directly; fail closed rather than falling through to unrelated top-level `foo.m`.
                // Inside a top-level file, bare `foo(arg)` may still dispatch to an object method on `arg`.
                if (codeInfo.package.length > 0 || !isNonObjectCallArgs) {
                    return { kind: 'not_found' }
                }
            }
            const localCtx = ownedScopes.find(s => s.scope === localFn.functionScopeInfo)
            return await resolveOutputTypeOfFn(
                localFn.functionScopeInfo,
                canonicalUri,
                codeInfo,
                sourceIndex,
                localCtx?.importTable.getScopeImports()
            )
        }
    }

    // Step 5 (MATLAB R2019b+): Wildcard `import pkg.*` outranks `private/` and bare workspace symbols.
    if (inheritNestedImports) {
        const r19bWildcard = await resolveWildcardImports()
        if (r19bWildcard != null) {
            return r19bWildcard
        }
    }

    // Step 6: `private/<name>.m` takes precedence over bare path classes/functions/builtins;
    // an out-of-workspace private file still shadows the path and must fail closed.
    if (!rawExpr.includes('.')) {
        const privateUri = await resolvePriv(rawExpr, canonicalUri)
        if (privateUri != null) {
            if (!deps.isUriInWorkspace(privateUri)) {
                return { kind: 'not_found' }
            }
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

    // Step 7: Package-qualified calls / static methods / class constructors / bare path functions / primitives
    if (rawParts.length >= 2) {
        return await resolveQualifiedSymbolExpr(rawExpr)
    }

    const classHit = await resolveClassByName(rawExpr, canonicalUri, undefined, deps)
    if (classHit.kind === 'primitive_type') {
        // Builtin constructors like `struct(w)` or `double(w)` can dispatch to object converter methods
        // unless the call has zero or provably non-object literal arguments.
        return isNonObjectCallArgs
            ? classHit
            : { kind: 'not_found' }
    }
    if (classHit.kind !== 'not_found') {
        // In soundness-pruning mode (requireSingleParamForSelfReceiver === true), bare `Other(t)` can
        // dispatch to a converter method `Target.Other(t)` on an object argument; only trust bare class
        // constructors when arguments are provably non-object literals (or 0 args).
        if (deps.requireSingleParamForSelfReceiver === true && !isNonObjectCallArgs) {
            return { kind: 'not_found' }
        }
        return classHit
    }

    // Bare workspace functions are polymorphic when called with arbitrary arguments (`makeObj(a)`
    // can dispatch to `Wrapper.makeObj`); only infer output type for 0-arg or literal-only calls.
    if (isNonObjectCallArgs) {
        const bareHit = await tryResolveWorkspaceFn(rawExpr)
        if (bareHit != null) {
            return await resolveOutputTypeOfFn(bareHit.fnScope, bareHit.uri, bareHit.codeInfo, bareHit.sourceIndex)
        }
    }

    return { kind: 'not_found' }
}

/**
 * Resolves the static receiver class of `varName` in `ctx` from:
 * 1. Self-receiver (`obj` in single-parameter non-static classdef method or constructor, untainted & unassigned)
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
    const ownerCtx = ownedScopes.find(s => s.scope === ownerScope) ?? ctx

    if (ownerScope instanceof MatlabFunctionScopeInfo) {
        const selfName = getDirectPresumedClassInstanceName(ownerScope)
        const selfParamMatches = deps.requireSingleParamForSelfReceiver === true
            ? hasSingleExplicitParameter(sourceIndex, ownerScope, varName)
            : isExplicitFirstParameter(sourceIndex, ownerScope, varName)
        const isGuaranteedSelf =
            selfName != null &&
            selfName === varName &&
            (ownerScope.functionInfo.isConstructor ||
                (varName !== 'varargin' && selfParamMatches))
        if (
            isGuaranteedSelf &&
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

        if (
            sourceIndex != null &&
            !hasScopeDynamicTaint(ownerScope) &&
            !hasNestedMutationOfVar(ownerScope, varName) &&
            !hasRootBodyAssignment(varName, ownerScope, sourceIndex)
        ) {
            const argTypes = parseArgumentsBlockTypes(sourceIndex, ownerScope)
            const declaredType = argTypes.get(varName)
            if (declaredType != null) {
                return await resolveClassByName(declaredType, canonicalUri, ownerCtx.importTable.getScopeImports(), deps)
            }
        }
    }

    const ctorAssign = extractSingleAssignmentConstructorExpr(
        varName,
        ownerScope,
        sourceIndex,
        ownerCtx.parentFunctionScopes,
        codeInfo.conditionalBlocks
    )
    if (ctorAssign != null) {
        return await resolveMonomorphicCallReturnClass(
            ctorAssign.expr,
            ctorAssign.isNonObjectCallArgs,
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
