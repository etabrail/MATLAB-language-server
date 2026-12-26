// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { Location, Position, Range, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from '../indexing/FileInfoIndex'
import {
    ClassHierarchyIndex,
    getConcreteMethodDeclarationLocation,
    getWorkspaceMethodAttributes,
    WorkspaceClassNode
} from '../indexing/ClassHierarchyIndex'
import { deriveClassDefFolder, TargetDescriptor } from '../indexing/CrossFileReferenceEngine'
import { parseFunctionHeader } from '../indexing/FieldPathExtractor'
import { referenceLocationKey } from '../indexing/ReferenceOccurrences'
import { RenameEdit, RenameEditSet } from './RenameEditSet'
import {
    classifyMethodAttributes,
    classifyPropertyAttributes,
    EMPTY_SCOPE_IMPORT_TABLE,
    ExactImportStatementItem,
    extractAccessorPropertySuffixRange,
    findPropertyAccessors,
    parseGlobalDeclarations,
    parsePersistentDeclarations,
    parseScopeImports,
    ScopeImportTable,
    skipHorizontalWhitespaceAndContinuations,
    getScopeUri,
    SourceIndex,
    splitClassRefComponents
} from '../indexing/MatlabSourceRecovery'
import { classifyClassFolderRelation } from '../indexing/WorkspaceAnalysisSnapshot'
import * as FileNameUtils from '../utils/FileNameUtils'
import {
    RenameEnvironmentInfo,
    RenameEnvironmentProvider,
    SymbolCollisionProbeRequest,
    SymbolCollisionProbeResult
} from './MatlabRenameEnvironmentService'
import {
    canonicalFileKey,
    normalizeFileSystemPath,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

export type RenameSiteConflictCause =
    | 'pre_r2026a_class_precedence'
    | 'shadows_bare_reference'
    | 'step1_variable_capture'
    | 'step2_exact_import_capture'
    | 'step2_import_hijack'
    | 'step3_nested_function_capture'
    | 'step4_local_function_capture'
    | 'step5_wildcard_import_capture'
    | 'step5_wildcard_reverse_capture'
    | 'step6_private_function_capture'
    | 'step7_object_function_capture'
    | 'step8_simulink_model_capture'
    | 'step9_current_folder_capture'
    | 'step10_builtin_capture'
    | 'step10_path_capture'

export type RenameDestinationConflictCause =
    | 'builtin_shadowing'
    | 'namespace_or_path_shadowing'
    | 'namespace_precedence_shadowing'
    | 'path_shadowing'
    | 'pre_r2026a_class_precedence'
    | 'simulink_model_shadowing'

export type RenameResourceConflictCause = 'destination_exists' | 'filesystem_shadowing'

export interface RenameSiteConflictInfo {
    readonly kind: 'site_conflict'
    readonly uri: string
    readonly range: Range
    readonly cause: RenameSiteConflictCause
    readonly relatedUri?: string
    readonly message: string
}

export interface RenameDestinationConflictInfo {
    readonly kind: 'destination_conflict'
    readonly uri: string
    readonly cause: RenameDestinationConflictCause
    readonly relatedUri?: string
    readonly message: string
}

export interface RenameResourceConflictInfo {
    readonly kind: 'resource_conflict'
    readonly uri: string
    readonly causes: readonly RenameResourceConflictCause[]
    readonly message: string
}

export type RenameBindingKind =
    | 'variable'
    | 'explicit_import'
    | 'primary_function'
    | 'local_function'
    | 'nested_function'
    | 'class_name'
    | 'method'
    | 'property'
    | 'event'
    | 'enumeration_member'

type LexicalBindingKind = 'variable' | 'explicit_import' | 'primary_function' | 'local_function' | 'nested_function'

export interface ExpectedAbsentRenamePath {
    readonly uri: string
    readonly fsPath: string
}

export interface RenameBindingConflictInfo {
    readonly kind: 'binding_conflict'
    readonly bindingKind: RenameBindingKind
    readonly uri: string
    readonly range: Range
    readonly message: string
}

export type RenameCollisionInfo =
    | RenameSiteConflictInfo
    | RenameDestinationConflictInfo
    | RenameResourceConflictInfo
    | RenameBindingConflictInfo

export interface PlannedResourceRename {
    readonly oldUri: string
    readonly newUri: string
    readonly oldFsPath: string
    readonly newFsPath: string
    readonly isDir: boolean
}

export interface RenameValidationInput {
    readonly target: TargetDescriptor
    readonly targetUri: string
    readonly targetPosition: Position
    readonly oldName: string
    readonly newName: string
    readonly plannedRenames: readonly PlannedResourceRename[]
    readonly edits: RenameEditSet
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly eligibleWorkspaceKeys?: ReadonlySet<string>
    readonly hierarchy?: ClassHierarchyIndex
    readonly envInfo: RenameEnvironmentInfo
    readonly renameEnvProvider: Pick<RenameEnvironmentProvider, 'probeSymbolCollisions'>
}

export type RenameValidationOutcome =
    | { readonly ok: true, readonly expectedAbsentPath?: ExpectedAbsentRenamePath }
    | {
        readonly ok: false
        readonly status: 'rejected' | 'partial' | 'unsupported'
        readonly reasonCode?: 'same_name' | 'invalid_identifier' | 'name_too_long' | 'reserved_keyword' | 'context_keyword' | 'symbolic_link'
        readonly reason: string
        readonly collisions?: RenameCollisionInfo[]
    }

const MATLAB_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]*$/

/**
 * MATLAB context-sensitive block/declaration keywords that can parse ambiguously
 * inside classdef bodies, functions, or methods.
 */
export const MATLAB_CONTEXT_SENSITIVE_KEYWORDS: ReadonlySet<string> = new Set([
    'arguments',
    'events',
    'methods',
    'properties',
    'enumeration'
])

const SHADOWING_FILE_EXT_RE = /\.(?:m|p|mlx|slx|mdl|mex[a-z0-9]+)$/i
const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function isMissingFsError (err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
}

interface ValidatorScopeContext {
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeKey: string
    readonly importTable: ScopeImportTable
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
}

function collectValidatorScopes (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    inheritNestedImports: boolean = true
): ValidatorScopeContext[] {
    const out: ValidatorScopeContext[] = []
    const fileKey = canonicalFileKey(codeInfo.uri)
    const globalImportTable = sourceIndex != null
        ? parseScopeImports(sourceIndex, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, codeInfo.uri, inheritNestedImports)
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
            ? parseScopeImports(sourceIndex, fnScope, codeInfo.conditionalBlocks, parentTable, codeInfo.uri, inheritNestedImports)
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
                    inheritNestedImports ? importTable : undefined,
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

function findEnclosingValidatorScope (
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

function getPackageRootDir (fsPath: string): string {
    let dir = path.dirname(normalizeFileSystemPath(fsPath))
    while (path.basename(dir).startsWith('+') || path.basename(dir).startsWith('@')) {
        const parent = path.dirname(dir)
        if (parent === dir) {
            break
        }
        dir = parent
    }
    return dir
}

function sameNormalizedPath (a: string, b: string): boolean {
    const na = normalizeFileSystemPath(a)
    const nb = normalizeFileSystemPath(b)
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function isCaseOnlyFsRename (oldFsPath: string, newFsPath: string): boolean {
    const normOld = normalizeFileSystemPath(oldFsPath)
    const normNew = normalizeFileSystemPath(newFsPath)
    const oldDir = path.dirname(normOld)
    const newDir = path.dirname(normNew)
    const oldBase = path.basename(normOld)
    const newBase = path.basename(normNew)
    const sameParent = process.platform === 'win32'
        ? oldDir.toLowerCase() === newDir.toLowerCase()
        : oldDir === newDir
    return sameParent && oldBase !== newBase && oldBase.toLowerCase() === newBase.toLowerCase()
}

function parseWhichEntry (raw: string): {
    readonly isBuiltin: boolean
    readonly isMethod: boolean
    readonly isStaticMethod: boolean
    readonly isSimulink: boolean
    readonly isNotFound: boolean
    readonly isClassFolderEntry: boolean
    readonly isPackageEntry: boolean
    readonly fsPath: string | null
    readonly methodClassName: string | null
} {
    const trimmed = raw.trim()
    // Match ONLY documented MATLAB not-found strings (never arbitrary directory names containing "not found")!
    if (
        trimmed.length === 0 ||
        /^'[^']+'\s+not\s+found\.?$/i.test(trimmed) ||
        /^not\s+found\.?$/i.test(trimmed)
    ) {
        return {
            isBuiltin: false,
            isMethod: false,
            isStaticMethod: false,
            isSimulink: false,
            isNotFound: true,
            isClassFolderEntry: false,
            isPackageEntry: false,
            fsPath: null,
            methodClassName: null
        }
    }
    const isBuiltin = /^built-in\s*\(/i.test(trimmed) || /\bis a built-in\b/i.test(trimmed)
    const commentIdx = trimmed.search(/\s%\s/)
    const annotationPart = commentIdx >= 0 ? trimmed.slice(commentIdx) : ''
    const methodMatch = /%\s*([A-Za-z][A-Za-z0-9_.]*)\s+(static\s+)?method\b/i.exec(annotationPart)
    const isMethod = methodMatch != null
    const isStaticMethod = methodMatch?.[2] != null

    // Strip trailing ` % ...` annotations (e.g. ` % Shadowed`, ` % Has no license`, ` % Class method`)
    const pathPart = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim()
    // Only recognize actual `.slx`/`.mdl` files OR documented Simulink model/library annotations (never class methods or folder names!)
    const isSimulink =
        /\.(?:slx|mdl)$/i.test(pathPart) ||
        (!isMethod && /%\s*[^\n]*\bSimulink\b[^\n]*\b(?:model|library|subsystem|loaded)\b/i.test(annotationPart))
    let fsPath: string | null = null
    if (!isBuiltin && (path.isAbsolute(pathPart) || /^[A-Za-z]:[\\/]/.test(pathPart))) {
        fsPath = normalizeFileSystemPath(pathPart)
    } else if (isBuiltin) {
        const parenMatch = /^built-in\s*\(([^)]+)\)/i.exec(trimmed)
        if (parenMatch != null && parenMatch[1].trim().length > 0) {
            const inner = parenMatch[1].trim()
            if (path.isAbsolute(inner) || /^[A-Za-z]:[\\/]/.test(inner)) {
                fsPath = normalizeFileSystemPath(inner)
            }
        }
    }

    const normalizedSlashes = (fsPath ?? pathPart).replace(/\\/g, '/')
    const isClassFolderEntry = /(?:^|\/)@[A-Za-z][A-Za-z0-9_]*\//.test(normalizedSlashes)
    const isPackageEntry = /(?:^|\/)\+[A-Za-z][A-Za-z0-9_]*\//.test(normalizedSlashes)

    return {
        isBuiltin,
        isMethod,
        isStaticMethod,
        isSimulink,
        isNotFound: false,
        isClassFolderEntry,
        isPackageEntry,
        fsPath,
        methodClassName: methodMatch != null ? methodMatch[1] : null
    }
}

interface CollisionLocation {
    readonly relatedUri?: string
}

function probeLocation (entry: ReturnType<typeof parseWhichEntry>): CollisionLocation {
    if (entry.isBuiltin || entry.fsPath == null || !path.isAbsolute(entry.fsPath)) {
        return {}
    }
    return { relatedUri: toCanonicalFileUri(entry.fsPath) }
}

function isSamePathOrDescendant (candidatePath: string, rootPath: string): boolean {
    const nc = normalizeFileSystemPath(candidatePath)
    const nr = normalizeFileSystemPath(rootPath)
    const cCmp = process.platform === 'win32' ? nc.toLowerCase() : nc
    const rCmp = process.platform === 'win32' ? nr.toLowerCase() : nr
    if (cCmp === rCmp) {
        return true
    }
    const prefix = rCmp.endsWith(path.sep) ? rCmp : `${rCmp}${path.sep}`
    return cCmp.startsWith(prefix)
}

function matchesFsName (actual: string, expected: string): boolean {
    return process.platform === 'win32' || process.platform === 'darwin'
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected
}

/**
 * Groups destination and sibling filesystem conflicts by canonical path across one validation
 * attempt. Keeps move order, places an occupied destination first within its move, and orders
 * remaining sibling matches by canonical UTF-16 key. Internal messages keep the first diagnostic.
 */
interface ResourceConflictFinding {
    readonly uri: string
    readonly cause: RenameResourceConflictCause
    readonly message: string
}

interface MutableResourceConflict {
    uri: string
    hasDestination: boolean
    hasShadowing: boolean
    message: string
}

class ResourceConflictCollector {
    private readonly order: string[] = []
    private readonly byKey = new Map<string, MutableResourceConflict>()
    private firstMessage: string | null = null

    getFirstMessage (): string | null {
        return this.firstMessage
    }

    recordMove (dest: ResourceConflictFinding | null, siblings: readonly ResourceConflictFinding[]): void {
        if (this.firstMessage == null) {
            this.firstMessage = dest?.message ?? siblings[0]?.message ?? null
        }
        const sortedSiblings = [...siblings].sort((a, b) => {
            const ka = canonicalFileKey(a.uri)
            const kb = canonicalFileKey(b.uri)
            return ka < kb ? -1 : ka > kb ? 1 : 0
        })
        const moveEntries: MutableResourceConflict[] = []
        const byMoveKey = new Map<string, MutableResourceConflict>()
        for (const finding of dest != null ? [dest, ...sortedSiblings] : sortedSiblings) {
            const key = canonicalFileKey(finding.uri)
            const isShadowing = finding.cause === 'filesystem_shadowing'
            let entry = byMoveKey.get(key)
            if (entry == null) {
                entry = {
                    uri: finding.uri,
                    hasDestination: !isShadowing,
                    hasShadowing: isShadowing,
                    message: finding.message
                }
                byMoveKey.set(key, entry)
                moveEntries.push(entry)
            } else {
                // Prefer the directory-entry spelling when destination and sibling checks match.
                if (isShadowing) {
                    entry.uri = finding.uri
                }
                entry.hasDestination = entry.hasDestination || !isShadowing
                entry.hasShadowing = entry.hasShadowing || isShadowing
            }
        }
        for (const entry of moveEntries) {
            const key = canonicalFileKey(entry.uri)
            const existing = this.byKey.get(key)
            if (existing == null) {
                this.byKey.set(key, { ...entry })
                this.order.push(key)
                continue
            }
            if (entry.hasShadowing) {
                existing.uri = entry.uri
            }
            existing.hasDestination = existing.hasDestination || entry.hasDestination
            existing.hasShadowing = existing.hasShadowing || entry.hasShadowing
        }
    }

    drain (): RenameResourceConflictInfo[] {
        const drained: RenameResourceConflictInfo[] = []
        for (const key of this.order) {
            const entry = this.byKey.get(key)
            if (entry != null) {
                const causes: RenameResourceConflictCause[] = []
                if (entry.hasDestination) {
                    causes.push('destination_exists')
                }
                if (entry.hasShadowing) {
                    causes.push('filesystem_shadowing')
                }
                drained.push({ kind: 'resource_conflict', uri: entry.uri, causes, message: entry.message })
            }
        }
        return drained
    }
}

interface ShadowingEntryOptions {
    readonly checkAtClass: boolean
    readonly checkPlusPkg: boolean
    readonly excludeExactBase?: string
}

async function collectShadowingEntries (
    dirPath: string,
    targetName: string,
    options: ShadowingEntryOptions
): Promise<string[]> {
    let entries: string[]
    try {
        entries = await fs.readdir(dirPath)
    } catch {
        return []
    }
    const matches: string[] = []
    for (const entryName of entries) {
        if (options.excludeExactBase != null && matchesFsName(entryName, options.excludeExactBase)) {
            continue
        }
        if (options.checkAtClass && matchesFsName(entryName, `@${targetName}`)) {
            matches.push(path.join(dirPath, entryName))
            continue
        }
        if (options.checkPlusPkg && matchesFsName(entryName, `+${targetName}`)) {
            matches.push(path.join(dirPath, entryName))
            continue
        }
        const extMatch = SHADOWING_FILE_EXT_RE.exec(entryName)
        if (extMatch != null) {
            const stem = entryName.slice(0, entryName.length - extMatch[0].length)
            if (matchesFsName(stem, targetName)) {
                matches.push(path.join(dirPath, entryName))
            }
        }
    }
    return matches
}

async function checkDirHasShadowingEntry (
    dirPath: string,
    targetName: string,
    options: ShadowingEntryOptions
): Promise<string | null> {
    const matches = await collectShadowingEntries(dirPath, targetName, options)
    return matches[0] ?? null
}

function collectOwnScopeBoundVariables (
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
function resolveScopeVariableBindings (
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

function hasDirectNestedFunction (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    fnName: string
): boolean {
    return scope instanceof MatlabFunctionScopeInfo && scope.functionScopes.has(fnName)
}

function hasNestedFunctionInScopeChain (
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

type ProposedExactImport =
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
 * through enclosing nested-function parents, honoring R2019b+ vs pre-R2019b semantics:
 * - R2019b+: A nested function's own exact `import pkg.x` suppresses an UNSHARED outer variable `x`
 *   (walking innermost -> outermost checking `ownVars` then `ownExact`).
 * - Pre-R2019b: Outer variables win over nested exact imports, and nested functions do NOT
 *   inherit parent imports (check ALL enclosing `ownVars` first, then only `ctx`'s own exact import).
 * A disputed alias stops the lookup without falling through to lower-precedence steps.
 */
function resolveLexicalStep1Or2 (
    ctx: ValidatorScopeContext,
    name: string,
    exactImportByScope: ReadonlyMap<ValidatorScopeContext['scope'], { readonly proposed: ProposedExactImport }>,
    sourceIndex: SourceIndex | null,
    isR2019bOrLater: boolean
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
    if (!isR2019bOrLater) {
        for (const frame of chain) {
            const ownVars = collectOwnScopeBoundVariables(frame, sourceIndex)
            if (ownVars.has(name)) {
                return { winner: 'variable' }
            }
        }
        return resolveOwnExact(ctx.scope)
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
class FileImportPrecedenceAnalysis {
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
        private readonly edits: RenameEditSet,
        private readonly isR2019bOrLater: boolean
    ) {
        this.projection = projectExactImportsForRename(scopes, oldName, newName, oldQualifiedName, newQualifiedName)
    }

    resolve (ctx: ValidatorScopeContext): LexicalStep1Or2Result {
        const state = this.getState(ctx)
        state.step12 ??= resolveLexicalStep1Or2(
            ctx, this.newName, this.projection, this.sourceIndex, this.isR2019bOrLater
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

function hasLocalFunctionInFile (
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

function bindingConflictMessage (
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
function collectUneditedBareReferencesInScope (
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
function classifyBareCallArgumentsForObjectDispatch (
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
function isPrecededByMemberDot (sourceIndex: SourceIndex | null, range: Range): boolean {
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

/**
 * Validates a Wave 6 cross-file or local MATLAB rename against:
 * 1. Dynamic MVM `namelengthmax` + `iskeyword` + context-sensitive keywords + no-op check
 * 2. Filesystem & `@Class`/`+pkg`/sibling destination collisions (with symlink/hardlink & case-only safety)
 * 3. Class & hierarchy member collisions (methods, properties, events, enumerations, constructors)
 * 4. Serialized MVM `which(candidate, '-all')`, `exist(..., 'builtin')`, and loaded Simulink checks
 * 5. Exact MathWorks 10-step caller-relative Function Precedence Order simulation across every
 *    edited site (plus wildcard-import reverse-capture detection across indexed files).
 */
export async function validateMatlabRename (input: RenameValidationInput): Promise<RenameValidationOutcome> {
    const {
        target,
        targetUri,
        targetPosition,
        oldName,
        newName,
        plannedRenames,
        edits,
        fileInfoIndex,
        documentManager,
        eligibleWorkspaceKeys,
        hierarchy,
        envInfo,
        renameEnvProvider
    } = input

    // 1. Dynamic MVM identifier & keyword validation
    if (newName === oldName) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'same_name',
            reason: `New name "${newName}" is identical to the current symbol name.`
        }
    }

    if (!MATLAB_IDENTIFIER_RE.test(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'invalid_identifier',
            reason: `"${newName}" is not a valid MATLAB identifier (must match ^[A-Za-z][A-Za-z0-9_]*$).`
        }
    }

    if (newName.length > envInfo.namelengthmax) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'name_too_long',
            reason: `"${newName}" exceeds MATLAB namelengthmax (${newName.length} > ${envInfo.namelengthmax}).`
        }
    }

    if (envInfo.keywords.has(newName)) {
        const releaseLabel = envInfo.matlabRelease.length > 0 ? envInfo.matlabRelease : 'the active MATLAB release'
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'reserved_keyword',
            reason: `"${newName}" is a reserved MATLAB keyword in ${releaseLabel}.`
        }
    }

    if (MATLAB_CONTEXT_SENSITIVE_KEYWORDS.has(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'context_keyword',
            reason: `"${newName}" is a context-sensitive MATLAB declaration keyword and is rejected to prevent ambiguous parsing.`
        }
    }

    if (process.platform === 'win32' && plannedRenames.length > 0 && WINDOWS_RESERVED_DEVICE_NAME_RE.test(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'invalid_identifier',
            reason: `"${newName}" is a reserved Windows device filename and cannot be used as a file or class folder name.`
        }
    }

    const collisions: RenameCollisionInfo[] = []
    const seenBindings = new Set<string>()
    const emitBindingConflict = (
        bindingKind: RenameBindingKind,
        uri: string,
        range: Range,
        message: string
    ): void => {
        const bindingKey = referenceLocationKey({ uri, range })
        if (seenBindings.has(bindingKey)) {
            return
        }
        seenBindings.add(bindingKey)
        collisions.push({
            kind: 'binding_conflict',
            bindingKind,
            uri,
            range,
            message
        })
    }
    const seenSites = new Set<string>()
    const emitSiteConflict = (
        cause: RenameSiteConflictCause,
        uri: string,
        range: Range,
        message: string,
        relatedUri?: string
    ): void => {
        // One winning cause per physical caller/reference range per attempt.
        const siteKey = referenceLocationKey({ uri, range })
        if (seenSites.has(siteKey)) {
            return
        }
        seenSites.add(siteKey)
        collisions.push({
            kind: 'site_conflict',
            uri,
            range,
            cause,
            ...(relatedUri != null ? { relatedUri } : {}),
            message
        })
    }
    const seenDestinations = new Set<string>()
    const emitDestinationConflict = (
        cause: RenameDestinationConflictCause,
        uri: string,
        message: string,
        relatedUri?: string
    ): void => {
        // Repeated lookup contexts reporting the same destination identity count once;
        // distinct related paths and distinct causes remain distinct findings.
        const destKey = `${cause}|${canonicalFileKey(uri)}|${relatedUri != null ? canonicalFileKey(relatedUri) : ''}`
        if (seenDestinations.has(destKey)) {
            return
        }
        seenDestinations.add(destKey)
        collisions.push({
            kind: 'destination_conflict',
            uri,
            cause,
            ...(relatedUri != null ? { relatedUri } : {}),
            message
        })
    }

    // 2. Local-file target scope collision & shadowing validation
    if (target.kind === 'local_file') {
        const entry = fileInfoIndex.getEntry(targetUri)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        const sourceIndex = SourceIndex.forOpenDocumentUri(targetUri, fileInfoIndex, documentManager)
        if (entry == null || codeInfo == null || sourceIndex == null) {
            return {
                ok: false,
                status: 'partial',
                reason: `Source code for "${targetUri}" is unavailable for local rename validation.`
            }
        }
        const scopes = collectValidatorScopes(codeInfo, sourceIndex, envInfo.isR2019bOrLater)
        const enclosingCtx = findEnclosingValidatorScope(scopes, targetPosition)
        const targetFileEdits = edits.getFile(canonicalFileKey(targetUri))?.edits ?? []

        const affectedScopes: ValidatorScopeContext[] = []
        if (target.localSubtype === 'local_function') {
            affectedScopes.push(...scopes)
        } else if (target.localSubtype === 'nested_function') {
            const declPos = target.localDeclarations[0]?.range.start ?? targetPosition
            const declCtx = findEnclosingValidatorScope(scopes, declPos)
            if (declCtx.scope instanceof MatlabFunctionScopeInfo) {
                const ownerScope = declCtx.scope.parentScope instanceof MatlabFunctionScopeInfo
                    ? declCtx.scope.parentScope
                    : declCtx.scope
                for (const ctx of scopes) {
                    if (ctx.scope === ownerScope || ctx.parentFunctionScopes.includes(ownerScope)) {
                        affectedScopes.push(ctx)
                    }
                }
            } else {
                affectedScopes.push(declCtx)
            }
        } else if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
            // Variable target: find owning function scope (walking up for nested_shared_var,
            // stopping immediately when a scope declares its own parameter or persistent binding).
            let ownerScope: MatlabFunctionScopeInfo = enclosingCtx.scope
            const ownPersistents = parsePersistentDeclarations(sourceIndex, enclosingCtx.scope)
            const ownShadows =
                enclosingCtx.scope.inputArgs.has(oldName) ||
                enclosingCtx.scope.outputArgs.has(oldName) ||
                ownPersistents.has(oldName)
            if (!ownShadows) {
                for (let idx = enclosingCtx.parentFunctionScopes.length - 1; idx >= 0; idx--) {
                    const parent = enclosingCtx.parentFunctionScopes[idx]
                    const parentPersistents = parsePersistentDeclarations(sourceIndex, parent)
                    if (
                        parent.inputArgs.has(oldName) ||
                        parent.outputArgs.has(oldName) ||
                        parentPersistents.has(oldName)
                    ) {
                        ownerScope = parent
                        break
                    }
                    if (parent.variables.has(oldName)) {
                        ownerScope = parent
                    }
                }
            }
            const ctxByScope = new Map<MatlabFunctionScopeInfo, ValidatorScopeContext>()
            for (const s of scopes) {
                if (s.scope instanceof MatlabFunctionScopeInfo) {
                    ctxByScope.set(s.scope, s)
                }
            }
            const editedScopeKeys = new Set<string>()
            for (const edit of targetFileEdits) {
                editedScopeKeys.add(findEnclosingValidatorScope(scopes, edit.location.range.start).scopeKey)
            }
            for (const ctx of scopes) {
                if (ctx.scope === ownerScope) {
                    affectedScopes.push(ctx)
                    continue
                }
                const ownerIdx = ctx.parentFunctionScopes.indexOf(ownerScope)
                if (ownerIdx < 0 || !(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                    continue
                }
                // Check whether a strict descendant is completely shielded from sharing the
                // renamed outer variable `newName` (note: shadowing `oldName` does NOT shield
                // against sharing `newName`, and nested `persistent`/`global newName` is a
                // MATLAB compile error when an enclosing function defines `newName`):
                //  1. Unedited scope shielded by a strictly-below `inputArgs`/`outputArgs` parameter `newName`.
                //  2. On R2019b+, unedited scope with no own `newName` variable binding shielded by
                //     an unambiguous strictly-below exact import for `newName`.
                const subChain: MatlabFunctionScopeInfo[] = [
                    ...ctx.parentFunctionScopes.slice(ownerIdx + 1),
                    ctx.scope
                ]
                const hasEditInScope = editedScopeKeys.has(ctx.scopeKey)
                const shieldedByNewNameParam =
                    !hasEditInScope &&
                    subChain.some(s => s.inputArgs.has(newName) || s.outputArgs.has(newName))
                const shieldedByR2019bExactImport =
                    envInfo.isR2019bOrLater &&
                    !hasEditInScope &&
                    !collectOwnScopeBoundVariables(ctx.scope, sourceIndex).has(newName) &&
                    !hasDirectNestedFunction(ctx.scope, newName) &&
                    !subChain.some(s => ctxByScope.get(s)?.importTable.hasOwnAmbiguity === true) &&
                    subChain.some(s => ctxByScope.get(s)?.importTable.getOwnExactByAlias().has(newName) === true)
                if (shieldedByNewNameParam || shieldedByR2019bExactImport) {
                    continue
                }
                affectedScopes.push(ctx)
            }
        } else {
            affectedScopes.push(enclosingCtx)
        }

        // Check every affected scope for variable, function, import, or bare-reference collisions.
        // Bindings (variables, functions, explicit imports) are emitted once per physical range in
        // first-encounter order; bare calls remain separate per occurrence.
        const topLevelConflict = codeInfo.globalScopeInfo.functionScopes.get(newName)
        const classdefDecl = codeInfo.globalScopeInfo.classScope?.classdefInfo?.declarationNameId
        const isScriptFile = classdefDecl == null && !Array.from(codeInfo.globalScopeInfo.functionScopes.values()).some(fn => fn.isPublic)
        if (target.localSubtype === 'local_function' && isScriptFile) {
            const scriptStem = FileNameUtils.getFileBasenameWithoutExt(targetUri)
            if (scriptStem != null && scriptStem.length > 0 && (
                scriptStem === newName ||
                ((process.platform === 'win32' || process.platform === 'darwin') && scriptStem.toLowerCase() === newName.toLowerCase())
            )) {
                const declRange = target.localDeclarations[0]?.range ?? Range.create(targetPosition, targetPosition)
                emitBindingConflict(
                    'primary_function',
                    targetUri,
                    declRange,
                    `Renaming local function "${oldName}" to "${newName}" collides with script file name "${scriptStem}".`
                )
            }
        }
        const variableBindings = resolveScopeVariableBindings(scopes, sourceIndex, newName)
        const emitFunctionConflict = (
            fnInfo: MatlabFunctionInfo | undefined,
            bindingKind: LexicalBindingKind,
            ctx: ValidatorScopeContext
        ): void => {
            if (fnInfo?.functionScopeInfo != null) {
                emitBindingConflict(bindingKind, targetUri, fnInfo.functionScopeInfo.declarationNameId.range, bindingConflictMessage(bindingKind, oldName, newName, targetUri, ctx))
            }
        }
        for (const ctx of affectedScopes) {
            const variableRange = variableBindings.get(ctx.scope)
            if (variableRange != null) {
                emitBindingConflict('variable', targetUri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
            }

            if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                emitFunctionConflict(ctx.scope.functionScopes.get(newName), 'nested_function', ctx)
                for (const parent of ctx.parentFunctionScopes) {
                    emitFunctionConflict(parent.functionScopes.get(newName), 'nested_function', ctx)
                }
            }
            if (topLevelConflict != null) {
                emitFunctionConflict(topLevelConflict, topLevelConflict.isPublic ? 'primary_function' : 'local_function', ctx)
            }
            if (classdefDecl != null && classdefDecl.name === newName) {
                emitBindingConflict(
                    'class_name',
                    targetUri,
                    classdefDecl.range,
                    `Renaming "${oldName}" to "${newName}" collides with class "${newName}" in "${targetUri}".`
                )
            }

            const winningImport = ctx.importTable.getEffectiveExactItems().find(item => item.alias === newName)
            if (winningImport != null && winningImport.components.length > 0) {
                const importRange = winningImport.components[winningImport.components.length - 1].range
                emitBindingConflict('explicit_import', winningImport.uri, importRange, bindingConflictMessage('explicit_import', oldName, newName, targetUri, ctx, winningImport.qualifiedName))
            }

            // On pre-R2019b, wildcard imports outrank nested and local functions.
            if (
                !envInfo.isR2019bOrLater &&
                (target.localSubtype === 'local_function' || target.localSubtype === 'nested_function')
            ) {
                const scopeImports = ctx.importTable.getScopeImports()
                const localWildcardReqs: SymbolCollisionProbeRequest[] = []
                const localWildcardIdxByQualified = new Map<string, number>()
                for (const prefix of scopeImports.wildcardPrefixes) {
                    const wildcardCand = `${prefix}.${newName}`
                    if (!localWildcardIdxByQualified.has(wildcardCand)) {
                        localWildcardIdxByQualified.set(wildcardCand, localWildcardReqs.length)
                        localWildcardReqs.push({ candidate: wildcardCand, contextDir: '' })
                    }
                }
                if (localWildcardReqs.length > 0) {
                    const probed = await renameEnvProvider.probeSymbolCollisions(localWildcardReqs)
                    if (probed == null || probed.length !== localWildcardReqs.length) {
                        return {
                            ok: false,
                            status: 'partial',
                            reason: `Failed to verify pre-R2019b wildcard imports for "${newName}" in MATLAB MVM.`,
                            collisions
                        }
                    }
                    for (const pr of probed) {
                        if (pr.error != null) {
                            return {
                                ok: false,
                                status: 'partial',
                                reason: `Failed to verify pre-R2019b wildcard import candidate "${pr.candidate}": ${pr.error}`,
                                collisions
                            }
                        }
                    }
                    for (const prefix of scopeImports.wildcardPrefixes) {
                        const wildcardCand = `${prefix}.${newName}`
                        const probeIdx = localWildcardIdxByQualified.get(wildcardCand)
                        const probe = probeIdx != null ? probed[probeIdx] : undefined
                        let foundUri: string | undefined
                        if (eligibleWorkspaceKeys != null) {
                            for (const wsKey of eligibleWorkspaceKeys) {
                                const wsEntry = fileInfoIndex.getEntryByCanonicalKey(wsKey)
                                if (wsEntry?.status !== 'ok' || wsEntry.codeInfo == null || wsEntry.codeInfo.package !== prefix) {
                                    continue
                                }
                                const pubFn = wsEntry.codeInfo.globalScopeInfo.functionScopes.get(newName)
                                const clsDecl = wsEntry.codeInfo.globalScopeInfo.classScope?.classdefInfo?.declarationNameId.name
                                if (pubFn?.isPublic === true || clsDecl === newName) {
                                    foundUri = wsEntry.uri
                                    break
                                }
                            }
                        }
                        const foundExternal = probe != null && (
                            probe.isBuiltin ||
                            probe.hasLoadedSimulinkModel ||
                            probe.entries.some(raw => !parseWhichEntry(raw).isNotFound)
                        )
                        if (foundUri != null || foundExternal) {
                            emitSiteConflict(
                                'step5_wildcard_import_capture',
                                targetUri,
                                target.localDeclarations[0]?.range ?? Range.create(targetPosition, targetPosition),
                                `On pre-R2019b MATLAB, wildcard import "${prefix}.*" resolves "${wildcardCand}" ahead of ${target.localSubtype.replace('_', ' ')} "${newName}".`,
                                foundUri
                            )
                        }
                    }
                }
            }

            // Reject shadowing ANY existing bare function/unbound or class reference in the affected scope!
            const uneditedBareRanges = collectUneditedBareReferencesInScope(
                ctx, codeInfo, targetUri, sourceIndex, newName, edits, scopes
            )
            for (const refRange of uneditedBareRanges) {
                emitSiteConflict(
                    'shadows_bare_reference',
                    targetUri,
                    refRange,
                    `Renaming "${oldName}" to "${newName}" would shadow existing call/reference "${newName}" at line ${refRange.start.line + 1}.`
                )
            }
        }

        if (collisions.length > 0) {
            return {
                ok: false,
                status: 'rejected',
                reason: collisions[0].message,
                collisions
            }
        }
        return { ok: true }
    }

    // 3. Class-member collision checks (`class`, `local_class`, `static_method`, `private_static_method`)
    const resourceConflicts = new ResourceConflictCollector()
    let expectedAbsentPath: ExpectedAbsentRenamePath | undefined
    if (
        target.kind === 'class' ||
        target.kind === 'local_class' ||
        target.kind === 'static_method' ||
        target.kind === 'private_static_method'
    ) {
        const classKey = target.kind === 'class' ? target.canonicalDefKey : target.canonicalClassDefKey
        const classEntry = fileInfoIndex.getEntryByCanonicalKey(classKey)
        const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
        const classInfo = classCodeInfo?.globalScopeInfo.classScope
        const classDefUri = classEntry?.uri ?? targetUri
        const classdefInfo = classInfo?.classdefInfo
        const className = classdefInfo?.declarationNameId.name
        const wsClassNode: WorkspaceClassNode | undefined = hierarchy?.getWorkspaceClass(classKey)

        if (classInfo != null) {
            if (target.kind === 'class') {
                // Constructor collision: `newName` cannot collide with an existing non-constructor member of the class
                const existingMethod = classInfo.functionScopes.get(newName)
                const methodLocation = existingMethod != null && !existingMethod.isConstructor
                    ? (getConcreteMethodDeclarationLocation(existingMethod) ??
                        (existingMethod.prototypeDeclaration != null
                            ? Location.create(existingMethod.prototypeDeclaration.uri, existingMethod.prototypeDeclaration.declarationNameId.range)
                            : null))
                    : null
                if (methodLocation != null) {
                    emitBindingConflict(
                        'method',
                        methodLocation.uri,
                        methodLocation.range,
                        `Renaming class "${oldName}" to "${newName}" collides with existing method "${className ?? ''}.${newName}".`
                    )
                } else {
                    const existingProp = classInfo.properties.get(newName)
                    const existingEnum = classInfo.enumerations.get(newName)
                    const existingEvent = wsClassNode?.events.find(e => e.name === newName)
                    if (existingProp != null) {
                        emitBindingConflict(
                            'property',
                            classDefUri,
                            existingProp.range,
                            `Renaming class "${oldName}" to "${newName}" collides with existing property "${className ?? ''}.${newName}".`
                        )
                    } else if (wsClassNode != null && existingEvent != null) {
                        emitBindingConflict(
                            'event',
                            wsClassNode.defUri,
                            existingEvent.range,
                            `Renaming class "${oldName}" to "${newName}" collides with existing event "${className ?? ''}.${newName}".`
                        )
                    } else if (existingEnum != null) {
                        emitBindingConflict(
                            'enumeration_member',
                            classDefUri,
                            existingEnum.range,
                            `Renaming class "${oldName}" to "${newName}" collides with existing enumeration member "${className ?? ''}.${newName}".`
                        )
                    }
                }
            } else {
                // Member rename: cannot collide with constructor/class name or any other member (methods, props, events, enums).
                // An explicit constructor shares the class name and is reported once as `class_name`.
                if (classdefInfo != null && className != null && newName === className) {
                    emitBindingConflict(
                        'class_name',
                        classDefUri,
                        classdefInfo.declarationNameId.range,
                        `Renaming member "${oldName}" to "${newName}" collides with the class constructor "${className}".`
                    )
                } else {
                    const existingMethod = classInfo.functionScopes.get(newName)
                    const methodLocation = existingMethod != null
                        ? (getConcreteMethodDeclarationLocation(existingMethod) ??
                            (existingMethod.prototypeDeclaration != null
                                ? Location.create(existingMethod.prototypeDeclaration.uri, existingMethod.prototypeDeclaration.declarationNameId.range)
                                : Location.create(classDefUri, classdefInfo?.range ?? Range.create(0, 0, 0, 0))))
                        : null
                    if (methodLocation != null) {
                        emitBindingConflict(
                            'method',
                            methodLocation.uri,
                            methodLocation.range,
                            `Class "${className ?? ''}" already declares a method named "${newName}".`
                        )
                    }
                    const existingProp = classInfo.properties.get(newName)
                    if (existingProp != null) {
                        emitBindingConflict(
                            'property',
                            classDefUri,
                            existingProp.range,
                            `Class "${className ?? ''}" already declares a property named "${newName}".`
                        )
                    } else if (target.kind === 'local_class' && target.memberKind === 'property') {
                        const accessors = findPropertyAccessors(classInfo, newName)
                        if (accessors.length > 0) {
                            const classSource = SourceIndex.forOpenDocumentUri(classDefUri, fileInfoIndex, documentManager)
                            const { prefix, fnInfo } = accessors[0]
                            const declRange = fnInfo.functionScopeInfo?.declarationNameId.range ?? fnInfo.prototypeDeclaration?.declarationNameId.range
                            const suffixRange = classSource != null && declRange != null
                                ? (extractAccessorPropertySuffixRange(classSource, declRange, prefix, newName) ?? declRange)
                                : declRange
                            if (suffixRange != null) {
                                emitBindingConflict(
                                    'property',
                                    classDefUri,
                                    suffixRange,
                                    `Class "${className ?? ''}" already defines a ${prefix}${newName} accessor.`
                                )
                            }
                        }
                    }
                    const existingEvent = wsClassNode?.events.find(e => e.name === newName)
                    if (wsClassNode != null && existingEvent != null) {
                        emitBindingConflict(
                            'event',
                            wsClassNode.defUri,
                            existingEvent.range,
                            `Class "${className ?? ''}" already declares an event named "${newName}".`
                        )
                    }
                    const existingEnum = classInfo.enumerations.get(newName)
                    if (existingEnum != null) {
                        emitBindingConflict(
                            'enumeration_member',
                            classDefUri,
                            existingEnum.range,
                            `Class "${className ?? ''}" already declares an enumeration member named "${newName}".`
                        )
                    }
                }
            }
        }

        // An inline class member in an `@Class` folder can be shadowed by an unindexed/excluded
        // external method file `<@Class>/<newName>.m` even when no indexed declaration owns `newName`.
        // Check exactly that direct child (never a directory walk or parse of ignored files), and
        // carry an absent candidate forward so sealing rejects late creation of the same path.
        if (
            target.kind !== 'class' &&
            plannedRenames.length === 0 &&
            collisions.length === 0 &&
            classCodeInfo != null
        ) {
            const classDefFolder = deriveClassDefFolder(classCodeInfo)
            const classFolderFsPath = classDefFolder != null ? tryGetNormalizedFsPath(classDefFolder) : null
            if (classFolderFsPath != null) {
                const candidateFsPath = path.join(classFolderFsPath, `${newName}.m`)
                const shadowPaths = await collectShadowingEntries(classFolderFsPath, newName, {
                    checkAtClass: false,
                    checkPlusPkg: false
                })
                if (shadowPaths.length > 0) {
                    const siblingConflicts = shadowPaths.map(shadowPath => ({
                        uri: toCanonicalFileUri(shadowPath),
                        cause: 'filesystem_shadowing' as const,
                        message: `Class "${className ?? ''}" already has an external file "${path.basename(shadowPath)}" in "${classFolderFsPath}".`
                    }))
                    resourceConflicts.recordMove(null, siblingConflicts)
                } else {
                    try {
                        await fs.lstat(candidateFsPath)
                        resourceConflicts.recordMove({
                            uri: toCanonicalFileUri(candidateFsPath),
                            cause: 'filesystem_shadowing',
                            message: `Class "${className ?? ''}" already has an external file "${newName}.m" in "${classFolderFsPath}".`
                        }, [])
                    } catch (err: unknown) {
                        if (!isMissingFsError(err)) {
                            return {
                                ok: false,
                                status: 'partial',
                                reason: `Failed to inspect class member destination "${toCanonicalFileUri(candidateFsPath)}": ${String(err)}`
                            }
                        }
                        expectedAbsentPath = {
                            uri: toCanonicalFileUri(candidateFsPath),
                            fsPath: candidateFsPath
                        }
                    }
                }
            }
        }
    }

    // 3b. Defining-file local helper function collisions:
    // Renaming a public function, classdef, or external @Class/<method>.m to the name of a
    // file-local helper function defined in the same file produces a MATLAB syntax error.
    {
        const defKeysToCheck = new Set<string>()
        const checkNestedInsideRenamedFn = (
            rootFnScope: MatlabFunctionScopeInfo | undefined,
            fileUri: string
        ): void => {
            if (rootFnScope == null) {
                return
            }
            const nestedStack: MatlabFunctionScopeInfo[] = [rootFnScope]
            while (nestedStack.length > 0) {
                const curFnScope = nestedStack.pop() as MatlabFunctionScopeInfo
                const collidingNestedFn = curFnScope.functionScopes.get(newName)
                if (collidingNestedFn?.functionScopeInfo != null) {
                    emitBindingConflict(
                        'nested_function',
                        fileUri,
                        collidingNestedFn.functionScopeInfo.declarationNameId.range,
                        `Renaming "${oldName}" to "${newName}" collides with existing nested function "${newName}" in "${fileUri}".`
                    )
                }
                for (const childFn of curFnScope.functionScopes.values()) {
                    if (childFn.functionScopeInfo != null) {
                        nestedStack.push(childFn.functionScopeInfo)
                    }
                }
            }
        }
        if (target.kind === 'public_function' || target.kind === 'class') {
            defKeysToCheck.add(target.canonicalDefKey)
        } else if (
            target.kind === 'local_class' ||
            target.kind === 'static_method' ||
            target.kind === 'private_static_method'
        ) {
            const decls = target.kind === 'local_class' ? target.localDeclarations : target.declarations
            for (const decl of decls) {
                const declKey = canonicalFileKey(toCanonicalFileUri(decl.uri))
                if (declKey !== target.canonicalClassDefKey) {
                    defKeysToCheck.add(declKey)
                } else {
                    const clsEntry = fileInfoIndex.getEntryByCanonicalKey(declKey)
                    const clsCodeInfo = clsEntry?.status === 'ok' ? clsEntry.codeInfo : undefined
                    const inlineMethodScope = clsCodeInfo?.globalScopeInfo.classScope?.functionScopes.get(oldName)?.functionScopeInfo
                    if (clsEntry != null) {
                        checkNestedInsideRenamedFn(inlineMethodScope, clsEntry.uri)
                    }
                }
            }
        }
        for (const defKey of defKeysToCheck) {
            const defEntry = fileInfoIndex.getEntryByCanonicalKey(defKey)
            const defCodeInfo = defEntry?.status === 'ok' ? defEntry.codeInfo : undefined
            if (defEntry == null || defCodeInfo == null) {
                continue
            }
            const collidingLocalFn = defCodeInfo.globalScopeInfo.functionScopes.get(newName)
            if (collidingLocalFn?.functionScopeInfo != null) {
                emitBindingConflict(
                    'local_function',
                    defEntry.uri,
                    collidingLocalFn.functionScopeInfo.declarationNameId.range,
                    `Renaming "${oldName}" to "${newName}" collides with existing local function "${newName}" in "${defEntry.uri}".`
                )
            }
            // Also check nested functions inside the renamed primary function, external @Class/<method>.m,
            // or class constructor (when renaming a class).
            checkNestedInsideRenamedFn(defCodeInfo.globalScopeInfo.functionScopes.get(oldName)?.functionScopeInfo, defEntry.uri)
            if (target.kind === 'class') {
                checkNestedInsideRenamedFn(defCodeInfo.globalScopeInfo.classScope?.functionScopes.get(oldName)?.functionScopeInfo, defEntry.uri)
            }
        }
    }

    // 4. Filesystem & sibling mutual-shadowing collision checks for planned file/folder renames
    for (const rOp of plannedRenames) {
        let oldLstat
        try {
            oldLstat = await fs.lstat(rOp.oldFsPath)
        } catch {
            return {
                ok: false,
                status: 'partial',
                reason: `Rename source "${rOp.oldUri}" does not exist on disk.`
            }
        }
        if (oldLstat.isSymbolicLink()) {
            return {
                ok: false,
                status: 'unsupported',
                reasonCode: 'symbolic_link',
                reason: `Refusing to rename symbolic link "${rOp.oldUri}".`
            }
        }

        const isCaseOnly = isCaseOnlyFsRename(rOp.oldFsPath, rOp.newFsPath)
        let destLstat = null
        try {
            destLstat = await fs.lstat(rOp.newFsPath)
        } catch (err: unknown) {
            if (!isMissingFsError(err)) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `Failed to inspect rename destination "${rOp.newUri}": ${String(err)}`
                }
            }
        }

        let destConflict: ResourceConflictFinding | null = null
        if (destLstat != null) {
            const isSamePhysicalEntity =
                isCaseOnly &&
                !destLstat.isSymbolicLink() &&
                destLstat.dev === oldLstat.dev &&
                destLstat.ino === oldLstat.ino &&
                (oldLstat.isDirectory() || oldLstat.nlink <= 1)
            if (!isSamePhysicalEntity) {
                destConflict = {
                    uri: rOp.newUri,
                    cause: 'destination_exists',
                    message: `Rename destination "${path.basename(rOp.newFsPath)}" already exists on disk.`
                }
            }
        }

        // Check same-folder mutual shadowing (`bar.m` <-> `@bar/` <-> `+bar/`, `.p`, `.mlx`, `.mex*`)
        const parentDir = path.dirname(rOp.newFsPath)
        const oldBase = path.basename(rOp.oldFsPath)
        const isRootOrPkgSymbol = target.kind === 'public_function' || target.kind === 'class'
        const isInnerClassdefFile = target.kind === 'class' && !rOp.isDir && path.basename(parentDir).startsWith('@')
        const shadowPaths = await collectShadowingEntries(parentDir, newName, {
            checkAtClass: !isInnerClassdefFile && isRootOrPkgSymbol,
            checkPlusPkg: !isInnerClassdefFile && isRootOrPkgSymbol,
            excludeExactBase: oldBase
        })
        const siblingConflicts = shadowPaths.map(shadowPath => ({
            uri: toCanonicalFileUri(shadowPath),
            cause: 'filesystem_shadowing' as const,
            message: isInnerClassdefFile
                ? `Renamed classdef file "${newName}.m" conflicts with existing sibling "${path.basename(shadowPath)}" inside "${path.basename(parentDir)}".`
                : `Rename destination "${newName}" conflicts with existing sibling "${path.basename(shadowPath)}" in "${parentDir}".`
        }))
        resourceConflicts.recordMove(destConflict, siblingConflicts)
    }

    const groupedResources = resourceConflicts.drain()
    if (collisions.length > 0 || groupedResources.length > 0) {
        return {
            ok: false,
            status: 'rejected',
            reason: collisions[0]?.message ?? resourceConflicts.getFirstMessage() ?? groupedResources[0].message,
            collisions: [...collisions, ...groupedResources]
        }
    }

    // Shared workspace symbol lookup and release-aware ordered wildcard evaluator used across
    // `private_static_method`, `local_class` private methods, and workspace-scoped symbols.
    const workspaceSymbolUri = (qualified: string): string | undefined => {
        if (eligibleWorkspaceKeys == null) {
            return undefined
        }
        for (const wsKey of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
            if (e?.status !== 'ok' || e.codeInfo == null) {
                continue
            }
            const pkg = e.codeInfo.package
            const clsName = e.codeInfo.globalScopeInfo.classScope?.classdefInfo?.declarationNameId.name
            if (clsName != null) {
                const qCls = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
                if (qCls === qualified) {
                    return e.uri
                }
                if (qualified.startsWith(`${qCls}.`)) {
                    const member = qualified.slice(qCls.length + 1)
                    const fnInfo = e.codeInfo.globalScopeInfo.classScope?.functionScopes.get(member)
                    if (fnInfo != null && !fnInfo.isConstructor && fnInfo.isStaticMethod) {
                        // MATLAB `import Class.*` only imports accessible (non-strictly-private) static methods.
                        const wsNode = hierarchy?.getWorkspaceClass(wsKey)
                        let isAccessibleStatic = false
                        if (wsNode != null) {
                            const attrs = getWorkspaceMethodAttributes(wsNode, fnInfo)
                            isAccessibleStatic = attrs.isStatic === true && attrs.isStrictlyPrivateAccess === false
                        } else {
                            const classdefInfo = e.codeInfo.globalScopeInfo.classScope?.classdefInfo
                            const declRange = fnInfo.prototypeDeclaration?.declarationNameId.range ??
                                fnInfo.functionScopeInfo?.declarationNameId.range
                            if (classdefInfo != null && declRange != null && isPositionWithinRange(declRange.start, classdefInfo.range)) {
                                const srcIdx = SourceIndex.forOpenDocumentUri(e.uri, fileInfoIndex, documentManager)
                                const parsed = classifyMethodAttributes(srcIdx, classdefInfo, declRange.start)
                                isAccessibleStatic = parsed != null && parsed.isStatic === true && parsed.isStrictlyPrivateAccess === false
                            } else {
                                isAccessibleStatic = fnInfo.isPublic
                            }
                        }
                        if (isAccessibleStatic) {
                            return e.uri
                        }
                    }
                }
            }
            for (const [fnName, fnInfo] of e.codeInfo.globalScopeInfo.functionScopes.entries()) {
                if (fnInfo.isPublic) {
                    const qFn = pkg.length > 0 ? `${pkg}.${fnName}` : fnName
                    if (qFn === qualified) {
                        return e.uri
                    }
                }
            }
        }
        return undefined
    }

    const findWildcardCandidate = (
        qualified: string,
        indices: ReadonlyMap<string, number>,
        probes: readonly SymbolCollisionProbeResult[],
        excludeSelf?: (fsPath: string | null) => boolean
    ): CollisionLocation | undefined => {
        const uri = workspaceSymbolUri(qualified)
        if (uri != null) {
            return { relatedUri: uri }
        }
        const idx = indices.get(qualified)
        if (idx == null) {
            return undefined
        }
        const probe = probes[idx]
        if (probe.isBuiltin || probe.hasLoadedSimulinkModel) {
            return {}
        }
        for (const rawEntry of probe.entries) {
            const entry = parseWhichEntry(rawEntry)
            if (!entry.isNotFound && excludeSelf?.(entry.fsPath) !== true) {
                return probeLocation(entry)
            }
        }
        return undefined
    }

    const evaluateOrderedWildcardImportStep = (
        ctx: ValidatorScopeContext,
        loc: Location,
        callerUri: string,
        callerBaseName: string,
        targetQualifiedOrNull: string | null,
        findCandidate: (wcQualified: string) => CollisionLocation | undefined
    ): 'resolved' | 'captured' | 'none' => {
        const scopeImports = ctx.importTable.getScopeImports()
        for (const wPrefix of scopeImports.wildcardPrefixes) {
            const wcQualified = `${wPrefix}.${newName}`
            if (targetQualifiedOrNull != null && wcQualified === targetQualifiedOrNull) {
                return 'resolved'
            }
            const candidate = findCandidate(wcQualified)
            if (candidate != null) {
                emitSiteConflict(
                    'step5_wildcard_import_capture',
                    callerUri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, wildcard import "${wPrefix}.*" would capture "${newName}" (${envInfo.isR2019bOrLater ? 'Step 5' : 'Step 2'}).`,
                    candidate.relatedUri
                )
                return 'captured'
            }
        }
        return 'none'
    }

    // For strictly class-scoped targets (`local_class` or `private_static_method`), verify intra-class
    // variable/method/import/private-helper shadowing at every edited site inside the class files and finish!
    if (target.kind === 'local_class' || target.kind === 'private_static_method') {
        const classKey = target.canonicalClassDefKey
        const classFileKeys = new Set<string>([
            classKey,
            ...fileInfoIndex.getClassContributionKeys(classKey)
        ])
        // Include ALL files belonging to `@Class/` (including unedited `@Class/private/*.m` helpers!)
        const classEntryForFolder = fileInfoIndex.getEntryByCanonicalKey(classKey)
        let classDefFolder = classEntryForFolder?.status === 'ok' ? classEntryForFolder.codeInfo?.classDefFolder : undefined
        if (classDefFolder == null && classEntryForFolder != null) {
            const cFs = tryGetNormalizedFsPath(classEntryForFolder.uri)
            if (cFs != null && path.basename(path.dirname(cFs)).startsWith('@')) {
                classDefFolder = toCanonicalFileUri(path.dirname(cFs))
            }
        }
        if (classDefFolder != null) {
            const folder = prepareCanonicalFolderKey(classDefFolder)
            for (const entry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
                if (classifyClassFolderRelation(entry.uri, classDefFolder) !== 'none') {
                    classFileKeys.add(entry.canonicalKey)
                }
            }
        }
        // Include any additional files that hold edited locations
        for (const group of edits.fileGroups) {
            classFileKeys.add(group.fileKey)
        }

        // Pre-prepare scopes & batched MVM wildcard collision probes across all class files
        interface ClassFilePrep {
            readonly cKey: string
            readonly cEntry: NonNullable<ReturnType<FileInfoIndex['getEntryByCanonicalKey']>>
            readonly cCodeInfo: MatlabCodeInfo
            readonly cSource: SourceIndex | null
            readonly cDirPath: string
            readonly cBaseName: string
            readonly cScopes: readonly ValidatorScopeContext[]
        }
        const classPreps: ClassFilePrep[] = []
        const classWildcardReqs: SymbolCollisionProbeRequest[] = []
        const classWildcardProbeIdxByQualified = new Map<string, number>()
        const skipSelfWildcardQualified = target.kind === 'private_static_method'
            ? `${target.qualifiedClassName}.${newName}`
            : null

        for (const cKey of classFileKeys) {
            const cEntry = fileInfoIndex.getEntryByCanonicalKey(cKey)
            const cCodeInfo = cEntry?.status === 'ok' ? cEntry.codeInfo : undefined
            const cSource = cEntry != null ? SourceIndex.forOpenDocumentUri(cEntry.uri, fileInfoIndex, documentManager) : null
            if (cEntry == null || cCodeInfo == null) {
                continue
            }
            const cFsPath = tryGetNormalizedFsPath(cEntry.uri) ?? ''
            const cDirPath = cFsPath.length > 0 ? path.dirname(cFsPath) : ''
            const cBaseName = path.basename(cFsPath.length > 0 ? cFsPath : cEntry.uri)
            const cScopes = collectValidatorScopes(cCodeInfo, cSource, envInfo.isR2019bOrLater)
            classPreps.push({ cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes })

            if (target.kind === 'private_static_method' || target.memberKind === 'method') {
                for (const ctx of cScopes) {
                    const snap = ctx.importTable.getScopeImports()
                    for (const wPrefix of snap.wildcardPrefixes) {
                        const wcQualified = `${wPrefix}.${newName}`
                        if (
                            wcQualified === skipSelfWildcardQualified ||
                            workspaceSymbolUri(wcQualified) != null ||
                            classWildcardProbeIdxByQualified.has(wcQualified)
                        ) {
                            continue
                        }
                        classWildcardProbeIdxByQualified.set(wcQualified, classWildcardReqs.length)
                        classWildcardReqs.push({ candidate: wcQualified, contextDir: '' })
                    }
                }
            }
        }

        let classWildcardProbeResults: readonly SymbolCollisionProbeResult[] = []
        if (classWildcardReqs.length > 0) {
            const probed = await renameEnvProvider.probeSymbolCollisions(classWildcardReqs)
            if (probed == null || probed.length !== classWildcardReqs.length) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: 'Unable to probe competing wildcard import candidates in MATLAB MVM.'
                }
            }
            for (const pr of probed) {
                if (pr.error != null) {
                    return {
                        ok: false,
                        status: 'partial',
                        reason: `MATLAB collision probe failed for wildcard candidate "${pr.candidate}": ${pr.error}`
                    }
                }
            }
            classWildcardProbeResults = probed
        }

        const findClassWildcard = (qualified: string): CollisionLocation | undefined =>
            findWildcardCandidate(qualified, classWildcardProbeIdxByQualified, classWildcardProbeResults)

        const classImportAnalyses = new Map<string, FileImportPrecedenceAnalysis>()
        if (target.kind === 'private_static_method') {
            const oldQualifiedStatic = `${target.qualifiedClassName}.${oldName}`
            const postQualifiedStatic = `${target.qualifiedClassName}.${newName}`

            // Check `+Class/newName.m` namespace precedence inside workspace for `Class.newName`
            if (eligibleWorkspaceKeys != null) {
                for (const wsKey of eligibleWorkspaceKeys) {
                    const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
                    if (e?.status !== 'ok' || e.codeInfo == null) {
                        continue
                    }
                    if (e.codeInfo.package === target.qualifiedClassName) {
                        const fn = e.codeInfo.globalScopeInfo.functionScopes.get(newName)
                        const cls = e.codeInfo.globalScopeInfo.classScope
                        if (fn?.isPublic === true || cls?.classdefInfo?.declarationNameId.name === newName) {
                            emitDestinationConflict(
                                'namespace_precedence_shadowing',
                                e.uri,
                                `Private static method "${postQualifiedStatic}" would be shadowed by namespace member in "${e.uri}".`,
                                target.classDefUri
                            )
                        }
                    }
                }
            }

            for (const { cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes } of classPreps) {
                let importAnalysis = classImportAnalyses.get(cKey)
                if (importAnalysis == null) {
                    importAnalysis = new FileImportPrecedenceAnalysis(
                        cScopes, cCodeInfo, cEntry.uri, cSource, oldName, newName,
                        oldQualifiedStatic, postQualifiedStatic, edits, envInfo.isR2019bOrLater
                    )
                    classImportAnalyses.set(cKey, importAnalysis)
                }
                const importProjection = importAnalysis.projection

                // Emit direct same-scope import clashes first at the pre-existing import's identifier.
                for (const ctx of cScopes) {
                    const proposed = importProjection.get(ctx.scope)?.proposed
                    if (proposed?.kind === 'disputed' && proposed.competingItem.components.length > 0) {
                        const item = proposed.competingItem
                        emitBindingConflict(
                            'explicit_import',
                            item.uri,
                            item.components[item.components.length - 1].range,
                            bindingConflictMessage('explicit_import', oldName, newName, targetUri, ctx, item.qualifiedName)
                        )
                    }
                }

                // Second pass: R2019b+ same-scope exact-import legality + reverse exact/wildcard capture
                let variableBindings: ReadonlyMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, Range> | undefined
                for (const ctx of cScopes) {
                    const proj = importProjection.get(ctx.scope)
                    const ownVars = collectOwnScopeBoundVariables(ctx.scope, cSource)
                    if (proj?.introducesDirectImport === true && envInfo.isR2019bOrLater) {
                        if (ownVars.has(newName) && cSource != null) {
                            variableBindings ??= resolveScopeVariableBindings(cScopes, cSource, newName)
                            const variableRange = variableBindings.get(ctx.scope)
                            if (variableRange != null) {
                                emitBindingConflict('variable', cEntry.uri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
                            }
                        }
                        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                            const nestedFn = ctx.scope.functionScopes.get(newName)
                            if (nestedFn?.functionScopeInfo != null) {
                                emitBindingConflict(
                                    'nested_function',
                                    cEntry.uri,
                                    nestedFn.functionScopeInfo.declarationNameId.range,
                                    bindingConflictMessage('nested_function', oldName, newName, targetUri, ctx)
                                )
                            }
                        }
                    }

                    const step12 = importAnalysis.resolve(ctx)
                    if (
                        proj?.introducesEffectiveImport === true &&
                        step12.winner === 'exact_import' &&
                        step12.qualifiedName === postQualifiedStatic
                    ) {
                        const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                        for (const refRange of uneditedBareRanges) {
                            emitSiteConflict(
                                'step2_import_hijack',
                                cEntry.uri,
                                refRange,
                                `Renaming import to "${postQualifiedStatic}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                            )
                        }
                    }

                    // Reverse wildcard capture if this scope has `import Class.*` (including unedited `@Class/private` helpers!)
                    // Uses own/shared scope variables (NOT unshared outer variables) and stops if an earlier wildcard
                    // import already supplies `newName` (matching MATLAB's top-to-bottom wildcard import order).
                    const snap = ctx.importTable.getScopeImports()
                    const targetWcIdx = snap.wildcardPrefixes.indexOf(target.qualifiedClassName)
                    if (targetWcIdx >= 0) {
                        const earlierWildcardWins = snap.wildcardPrefixes
                            .slice(0, targetWcIdx)
                            .some(earlierPrefix => findClassWildcard(`${earlierPrefix}.${newName}`) != null)
                        const shadowedByHigher =
                            ownVars.has(newName) ||
                            proj?.hasEffectiveExactImport === true ||
                            earlierWildcardWins ||
                            (
                                envInfo.isR2019bOrLater &&
                                (hasNestedFunctionInScopeChain(ctx, newName) || hasLocalFunctionInFile(cCodeInfo, newName))
                            )
                        if (!shadowedByHigher) {
                            const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                            for (const refRange of uneditedBareRanges) {
                                emitSiteConflict(
                                    'step5_wildcard_reverse_capture',
                                    cEntry.uri,
                                    refRange,
                                    `Renaming to "${postQualifiedStatic}" would hijack existing bare call "${newName}" via "import ${target.qualifiedClassName}.*" at ${cBaseName}:${refRange.start.line + 1}.`
                                )
                            }
                        }
                    }
                }

                // Check every bare edited site inside this class file (Steps 1-6, release-aware ordered wildcard)
                for (const edit of edits.getFile(cKey)?.edits ?? []) {
                    const loc = edit.location
                    if (edit.role === 'declaration' || edit.role === 'import' || edit.role === 'metaclass' || edit.role === 'layout') {
                        continue
                    }
                    if (isPrecededByMemberDot(cSource, loc.range)) {
                        continue
                    }
                    const ctx = findEnclosingValidatorScope(cScopes, loc.range.start)
                    if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(loc.range.start, ctx.scope.declarationNameId.range)) {
                        continue
                    }
                    const step12 = importAnalysis.resolve(ctx)
                    if (step12.winner === 'variable') {
                        emitSiteConflict(
                            'step1_variable_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, renamed private static call "${newName}" would be captured by variable "${newName}" (Step 1).`
                        )
                        continue
                    }
                    if (step12.winner === 'exact_import') {
                        if (step12.qualifiedName === postQualifiedStatic) {
                            continue
                        }
                        emitSiteConflict(
                            'step2_exact_import_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, explicit import "${step12.qualifiedName}" would capture "${newName}" (Step 2).`
                        )
                        continue
                    }
                    if (step12.winner === 'disputed') {
                        continue
                    }
                    // Pre-R2019b: ordered wildcard import resolution runs BEFORE nested & local functions!
                    if (!envInfo.isR2019bOrLater) {
                        const wcPre = evaluateOrderedWildcardImportStep(
                            ctx, loc, cEntry.uri, cBaseName, postQualifiedStatic, findClassWildcard
                        )
                        if (wcPre === 'resolved' || wcPre === 'captured') {
                            continue
                        }
                    }
                    if (hasNestedFunctionInScopeChain(ctx, newName)) {
                        emitSiteConflict(
                            'step3_nested_function_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, nested function "${newName}" would capture "${newName}" (Step 3).`
                        )
                        continue
                    }
                    if (hasLocalFunctionInFile(cCodeInfo, newName)) {
                        emitSiteConflict(
                            'step4_local_function_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, local function "${newName}" would capture "${newName}" (Step 4).`
                        )
                        continue
                    }
                    if (envInfo.isR2019bOrLater) {
                        const wcPost = evaluateOrderedWildcardImportStep(
                            ctx, loc, cEntry.uri, cBaseName, postQualifiedStatic, findClassWildcard
                        )
                        if (wcPost === 'resolved' || wcPost === 'captured') {
                            continue
                        }
                    }
                    if (cDirPath.length > 0) {
                        const privHit = await checkDirHasShadowingEntry(path.join(cDirPath, 'private'), newName, {
                            checkAtClass: false,
                            checkPlusPkg: false
                        })
                        if (privHit != null) {
                            emitSiteConflict(
                                'step6_private_function_capture',
                                loc.uri,
                                loc.range,
                                `At ${cBaseName}:${loc.range.start.line + 1}, private helper "${path.basename(privHit)}" would capture "${newName}" (Step 6).`,
                                toCanonicalFileUri(privHit)
                            )
                        }
                    }
                }
            }
        } else if (target.kind === 'local_class' && target.memberKind === 'method') {
            // Check class methods' bare calls/local vars/imports/wildcards/private helpers won't capture or collide with renamed private method
            for (const { cKey, cEntry, cCodeInfo, cSource, cDirPath, cBaseName, cScopes } of classPreps) {
                const exactImportByScope = new Map<ValidatorScopeContext['scope'], { readonly proposed: ProposedExactImport }>()
                for (const ctx of cScopes) {
                    const qName = ctx.importTable.getOwnExactByAlias().get(newName)
                    const proposed: ProposedExactImport = qName != null
                        ? { kind: 'unique', qualifiedName: qName, introduced: false }
                        : { kind: 'absent' }
                    exactImportByScope.set(ctx.scope, { proposed })
                }
                const privateDirHit = cDirPath.length > 0
                    ? await checkDirHasShadowingEntry(path.join(cDirPath, 'private'), newName, {
                        checkAtClass: false,
                        checkPlusPkg: false
                    })
                    : null

                for (const edit of edits.getFile(cKey)?.edits ?? []) {
                    const loc = edit.location
                    if (edit.role === 'declaration' || edit.role === 'layout') {
                        continue
                    }
                    if (isPrecededByMemberDot(cSource, loc.range)) {
                        continue
                    }
                    const ctx = findEnclosingValidatorScope(cScopes, loc.range.start)
                    if (ctx.scope instanceof MatlabFunctionScopeInfo && isPositionWithinRange(loc.range.start, ctx.scope.declarationNameId.range)) {
                        continue
                    }
                    const step12 = resolveLexicalStep1Or2(ctx, newName, exactImportByScope, cSource, envInfo.isR2019bOrLater)
                    if (step12.winner === 'variable') {
                        emitSiteConflict(
                            'step1_variable_capture',
                            loc.uri,
                            loc.range,
                            `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by variable "${newName}".`
                        )
                        continue
                    }
                    if (step12.winner === 'exact_import') {
                        emitSiteConflict(
                            'step2_exact_import_capture',
                            loc.uri,
                            loc.range,
                            `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by explicit import "${step12.qualifiedName}".`
                        )
                        continue
                    }
                    if (!envInfo.isR2019bOrLater) {
                        const wcPre = evaluateOrderedWildcardImportStep(
                            ctx, loc, cEntry.uri, cBaseName, null, findClassWildcard
                        )
                        if (wcPre === 'captured') {
                            continue
                        }
                    }
                    if (hasNestedFunctionInScopeChain(ctx, newName)) {
                        emitSiteConflict(
                            'step3_nested_function_capture',
                            loc.uri,
                            loc.range,
                            `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by nested function "${newName}".`
                        )
                        continue
                    }
                    if (hasLocalFunctionInFile(cCodeInfo, newName)) {
                        emitSiteConflict(
                            'step4_local_function_capture',
                            loc.uri,
                            loc.range,
                            `Renamed method call "${newName}" at line ${loc.range.start.line + 1} would be captured by local function "${newName}".`
                        )
                        continue
                    }
                    if (envInfo.isR2019bOrLater) {
                        const wcPost = evaluateOrderedWildcardImportStep(
                            ctx, loc, cEntry.uri, cBaseName, null, findClassWildcard
                        )
                        if (wcPost === 'captured') {
                            continue
                        }
                    }
                    if (privateDirHit != null) {
                        emitSiteConflict(
                            'step6_private_function_capture',
                            loc.uri,
                            loc.range,
                            `At ${cBaseName}:${loc.range.start.line + 1}, private function "${path.basename(privateDirHit)}" would capture "${newName}" (Step 6) ahead of object method dispatch (Step 7).`,
                            toCanonicalFileUri(privateDirHit)
                        )
                    }
                }
                // Check if renaming private method to `newName` would hijack any existing bare `newName` call
                // reaching Step 7 (respecting full Steps 1-6 precedence and computed object arguments like `newM(C())`!).
                for (const ctx of cScopes) {
                    const step12 = resolveLexicalStep1Or2(ctx, newName, exactImportByScope, cSource, envInfo.isR2019bOrLater)
                    if (step12.winner !== 'none') {
                        continue
                    }
                    const scopeImports = ctx.importTable.getScopeImports()
                    const shadowedByWildcard = scopeImports.wildcardPrefixes.some(
                        wPrefix => findClassWildcard(`${wPrefix}.${newName}`) != null
                    )
                    if (
                        shadowedByWildcard ||
                        hasNestedFunctionInScopeChain(ctx, newName) ||
                        hasLocalFunctionInFile(cCodeInfo, newName) ||
                        privateDirHit != null
                    ) {
                        continue
                    }
                    const uneditedBareRanges = collectUneditedBareReferencesInScope(
                        ctx, cCodeInfo, cEntry.uri, cSource, newName, edits, cScopes
                    )
                    for (const refRange of uneditedBareRanges) {
                        if (classifyBareCallArgumentsForObjectDispatch(cSource, refRange) === 'may_pass_object') {
                            emitSiteConflict(
                                'step7_object_function_capture',
                                cEntry.uri,
                                refRange,
                                `Renaming private method "${oldName}" to "${newName}" could intercept existing call "${newName}" at line ${refRange.start.line + 1}.`
                            )
                        }
                    }
                }
            }
        }

        if (collisions.length > 0) {
            return {
                ok: false,
                status: 'rejected',
                reason: collisions[0].message,
                collisions
            }
        }
        return { ok: true, ...(expectedAbsentPath != null ? { expectedAbsentPath } : {}) }
    }

    // ========================================================================
    // 5. Workspace Targets (`public_function`, `class`, `static_method`):
    //    Built-in/Path Shadowing + Exact MathWorks 10-Step Caller-Relative Simulation
    // ========================================================================
    if (target.kind !== 'public_function' && target.kind !== 'class' && target.kind !== 'static_method') {
        return {
            ok: false,
            status: 'unsupported',
            reason: `Target kind "${target.kind}" is not supported for cross-file rename.`
        }
    }

    const targetDefUri = target.kind === 'static_method' ? target.classDefUri : target.defUri
    const targetDefFsPath = tryGetNormalizedFsPath(targetDefUri) ?? ''
    const targetDefDir = targetDefFsPath.length > 0 ? path.dirname(targetDefFsPath) : ''
    const targetPackageRootDir = targetDefFsPath.length > 0 ? getPackageRootDir(targetDefFsPath) : ''
    const targetPackage = target.packageName
    const postRenameQualified = target.kind === 'static_method'
        ? `${target.qualifiedClassName}.${newName}`
        : (targetPackage.length > 0 ? `${targetPackage}.${newName}` : newName)

    // Collect self paths to ignore ONLY on genuine case-only renames
    const caseOnlySelfRoots: string[] = []
    for (const rOp of plannedRenames) {
        if (isCaseOnlyFsRename(rOp.oldFsPath, rOp.newFsPath)) {
            caseOnlySelfRoots.push(rOp.oldFsPath)
        }
    }
    const isCaseOnlySelfPath = (fsPath: string | null): boolean =>
        fsPath != null && caseOnlySelfRoots.some(root => isSamePathOrDescendant(fsPath, root))

    // Inheriting subclasses (for static methods: `Sub.newName` and `+Sub/newName.m` checks)
    const inheritingSubclasses: WorkspaceClassNode[] = []
    if (target.kind === 'static_method' && hierarchy != null) {
        const subRes = hierarchy.getTransitiveSubclasses(target.canonicalClassDefKey)
        for (const sub of subRes.subclasses) {
            if (!sub.classInfo.functionScopes.has(oldName)) {
                inheritingSubclasses.push(sub)
            }
        }
    }

    // Build workspace class dispatch-eligible instance-method index for Step 7 (object-function capture).
    // Excludes constructors, static methods (cannot participate in unimported bare object dispatch),
    // and strictly-private methods (invisible outside their own class), working even when `hierarchy` is absent.
    const isWorkspaceClassEntryMethodDispatchEligible = (classKey: string): boolean | null => {
        const e = fileInfoIndex.getEntryByCanonicalKey(classKey)
        const cls = e?.status === 'ok' ? e.codeInfo?.globalScopeInfo.classScope : undefined
        if (e == null || cls == null) {
            return null
        }
        const mInfo = cls.functionScopes.get(newName)
        if (mInfo == null) {
            return null
        }
        if (mInfo.isConstructor || mInfo.isStaticMethod) {
            return false
        }
        const wsNode = hierarchy?.getWorkspaceClass(classKey)
        if (wsNode != null) {
            const attrs = getWorkspaceMethodAttributes(wsNode, mInfo)
            return attrs.isStatic !== true && attrs.isStrictlyPrivateAccess !== true
        }
        const classdefInfo = cls.classdefInfo
        const declRange = mInfo.prototypeDeclaration?.declarationNameId.range ??
            mInfo.functionScopeInfo?.declarationNameId.range
        if (classdefInfo != null && declRange != null && isPositionWithinRange(declRange.start, classdefInfo.range)) {
            const srcIdx = SourceIndex.forOpenDocumentUri(e.uri, fileInfoIndex, documentManager)
            const parsed = classifyMethodAttributes(srcIdx, classdefInfo, declRange.start)
            if (parsed != null) {
                return parsed.isStatic !== true && parsed.isStrictlyPrivateAccess !== true
            }
            // Unknown source attributes -> fail closed (treat as dispatch-eligible)
            return true
        }
        // Unprototyped external `@Class/method.m` defaults to public instance method
        return true
    }

    interface DispatchMethod { detail: string, location: CollisionLocation }
    let firstDispatchClass: DispatchMethod | undefined
    const workspaceClassKeysByQualifiedName = new Map<string, string[]>()
    if (eligibleWorkspaceKeys != null) {
        for (const key of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(key)
            const cls = e?.status === 'ok' ? e.codeInfo?.globalScopeInfo.classScope : undefined
            if (e == null || cls == null) {
                continue
            }
            const clsName = cls.classdefInfo?.declarationNameId.name
            if (clsName != null) {
                const pkg = e.codeInfo?.package ?? ''
                const qName = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
                let list = workspaceClassKeysByQualifiedName.get(qName)
                if (list == null) {
                    list = []
                    workspaceClassKeysByQualifiedName.set(qName, list)
                }
                list.push(key)
            }
            if (firstDispatchClass == null && isWorkspaceClassEntryMethodDispatchEligible(key) === true) {
                firstDispatchClass = {
                    detail: `workspace class method "${clsName ?? key}.${newName}"`,
                    location: { relatedUri: e.uri }
                }
            }
        }
    }

    // 5a. Build batched MVM `which(candidate, '-all')` + `exist(..., 'builtin')` probe requests
    const probeRequests: SymbolCollisionProbeRequest[] = []
    const probeIndexByKey = new Map<string, number>()
    const addProbe = (candidate: string, contextDir: string = ''): number => {
        const normDir = contextDir.length > 0 ? normalizeFileSystemPath(contextDir) : ''
        const dirKey = process.platform === 'win32' ? normDir.toLowerCase() : normDir
        const k = `${dirKey}|${candidate}`
        const existing = probeIndexByKey.get(k)
        if (existing != null) {
            return existing
        }
        const idx = probeRequests.length
        probeRequests.push({ candidate, contextDir: normDir })
        probeIndexByKey.set(k, idx)
        return idx
    }

    const rootDestProbeIdx = addProbe(postRenameQualified, '')
    const pkgRootDestProbeIdx = targetPackageRootDir.length > 0
        ? addProbe(postRenameQualified, targetPackageRootDir)
        : rootDestProbeIdx

    // For static methods, probe `Class.newName` / `pkg.Class.newName` AND every `Sub.newName`
    // (catches `+Class/newName.m` or `+pkg/+Class/newName.m` namespace precedence over `@Class/newName.m`!).
    // For class renames, collect static methods, enumerations, and constant properties (own + non-private
    // inherited workspace ancestors) and probe `NewClass.<member>` so external/non-.m `+NewClass/` shadows are caught too.
    const staticSubProbeIndices: Array<{ qualified: string, idx: number, ancestorSelfPaths?: ReadonlySet<string> }> = []
    const classQualifiedMembers = new Set<string>()
    const ancestorSelfPathsByMember = new Map<string, Set<string>>()
    const recordAncestorSelfPath = (memberName: string, uri: string): void => {
        const fsPath = tryGetNormalizedFsPath(uri)
        if (fsPath == null) {
            return
        }
        let set = ancestorSelfPathsByMember.get(memberName)
        if (set == null) {
            set = new Set<string>()
            ancestorSelfPathsByMember.set(memberName, set)
        }
        set.add(fsPath)
    }
    if (target.kind === 'static_method') {
        for (const sub of inheritingSubclasses) {
            const subQualified = `${sub.qualifiedName}.${newName}`
            staticSubProbeIndices.push({ qualified: subQualified, idx: addProbe(subQualified, '') })
        }
    } else if (target.kind === 'class') {
        const classKeysToInspect: Array<{ key: string, includePrivate: boolean, isAncestor: boolean }> = [
            { key: target.canonicalDefKey, includePrivate: true, isAncestor: false }
        ]
        if (hierarchy != null) {
            for (const anc of hierarchy.getTransitiveWorkspaceAncestors(target.canonicalDefKey)) {
                classKeysToInspect.push({ key: anc.canonicalKey, includePrivate: false, isAncestor: true })
            }
        }
        for (const { key: cKey, includePrivate, isAncestor } of classKeysToInspect) {
            const cEntry = fileInfoIndex.getEntryByCanonicalKey(cKey)
            const cInfo = cEntry?.status === 'ok' ? cEntry.codeInfo?.globalScopeInfo.classScope : undefined
            if (cEntry == null || cInfo == null) {
                continue
            }
            for (const [mName, mInfo] of cInfo.functionScopes.entries()) {
                if (mInfo.isStaticMethod && (includePrivate || mInfo.isPublic)) {
                    classQualifiedMembers.add(mName)
                    if (isAncestor) {
                        recordAncestorSelfPath(mName, cEntry.uri)
                        if (mInfo.functionScopeInfo != null) {
                            recordAncestorSelfPath(mName, getScopeUri(mInfo.functionScopeInfo))
                        }
                    }
                }
            }
            for (const enumName of cInfo.enumerations.keys()) {
                classQualifiedMembers.add(enumName)
                if (isAncestor) {
                    recordAncestorSelfPath(enumName, cEntry.uri)
                }
            }
            const cSourceIndex = SourceIndex.forEntry(cEntry, documentManager)
            if (cSourceIndex != null && cInfo.classdefInfo != null) {
                for (const prop of cInfo.properties.values()) {
                    const attrs = classifyPropertyAttributes(cSourceIndex, cInfo.classdefInfo, prop)
                    if (attrs.isConstant === true && (includePrivate || attrs.getAccess !== 'private')) {
                        classQualifiedMembers.add(prop.name)
                        if (isAncestor) {
                            recordAncestorSelfPath(prop.name, cEntry.uri)
                        }
                    }
                }
            }
        }
        for (const memberName of classQualifiedMembers) {
            const memberQualified = `${postRenameQualified}.${memberName}`
            staticSubProbeIndices.push({
                qualified: memberQualified,
                idx: addProbe(memberQualified, ''),
                ancestorSelfPaths: caseOnlySelfRoots.length > 0 ? ancestorSelfPathsByMember.get(memberName) : undefined
            })
        }
    }

    // Collect scopes once per workspace file and attempt, shared by edited-caller and reverse-wildcard passes.
    interface WorkspaceFileScopes {
        readonly fileKey: string
        readonly uri: string
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex | null
        readonly scopes: readonly ValidatorScopeContext[]
    }
    const workspaceScopesByFileKey = new Map<string, WorkspaceFileScopes | null>()
    const prepareWorkspaceFileScopes = (fileKey: string): WorkspaceFileScopes | null => {
        const cached = workspaceScopesByFileKey.get(fileKey)
        if (cached !== undefined) {
            return cached
        }
        const entry = fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            workspaceScopesByFileKey.set(fileKey, null)
            return null
        }
        const sourceIndex = SourceIndex.forOpenDocumentUri(entry.uri, fileInfoIndex, documentManager)
        const scopes = collectValidatorScopes(codeInfo, sourceIndex, envInfo.isR2019bOrLater)
        const prepared: WorkspaceFileScopes = { fileKey, uri: entry.uri, codeInfo, sourceIndex, scopes }
        workspaceScopesByFileKey.set(fileKey, prepared)
        return prepared
    }
    const oldTargetQualified = target.kind === 'static_method'
        ? `${target.qualifiedClassName}.${oldName}`
        : target.qualifiedName
    const workspaceImportAnalyses = new Map<string, FileImportPrecedenceAnalysis>()
    const getWorkspaceImportAnalysis = (file: WorkspaceFileScopes): FileImportPrecedenceAnalysis => {
        let analysis = workspaceImportAnalyses.get(file.fileKey)
        if (analysis == null) {
            analysis = new FileImportPrecedenceAnalysis(
                file.scopes, file.codeInfo, file.uri, file.sourceIndex, oldName, newName,
                oldTargetQualified, postRenameQualified, edits, envInfo.isR2019bOrLater
            )
            workspaceImportAnalyses.set(file.fileKey, analysis)
        }
        return analysis
    }

    // Pre-collect per-caller probe requests (wildcard imports, bare caller dirs) so we make ONE MVM batch call!
    interface CallerFilePrep extends WorkspaceFileScopes {
        readonly fsPath: string
        readonly dirPath: string
        readonly edits: readonly RenameEdit[]
    }
    const callerPreps: CallerFilePrep[] = []
    const wildcardProbeMap = new Map<string, number>()
    const callerDirProbeMap = new Map<string, number>()

    for (const group of edits.fileGroups) {
        const fileKey = group.fileKey
        const prepared = prepareWorkspaceFileScopes(fileKey)
        if (prepared == null) {
            continue
        }
        const fsPath = tryGetNormalizedFsPath(prepared.uri) ?? ''
        const dirPath = fsPath.length > 0 ? path.dirname(fsPath) : ''
        callerPreps.push({ ...prepared, fsPath, dirPath, edits: group.edits })

        if (dirPath.length > 0) {
            callerDirProbeMap.set(fileKey, addProbe(newName, dirPath))
        }
        for (const ctx of prepared.scopes) {
            const snap = ctx.importTable.getScopeImports()
            for (const wPrefix of snap.wildcardPrefixes) {
                const wcCand = `${wPrefix}.${newName}`
                if (wcCand !== postRenameQualified && !wildcardProbeMap.has(wcCand)) {
                    wildcardProbeMap.set(wcCand, addProbe(wcCand, ''))
                }
            }
        }
    }

    // Pre-collect reverse-wildcard workspace scopes AND any earlier competing wildcard prefixes
    // (before `targetWildcardOwner`) into the SAME single batched MVM probe call!
    const targetWildcardOwner = target.kind === 'static_method'
        ? target.qualifiedClassName
        : targetPackage
    const reverseWildcardPreps: WorkspaceFileScopes[] = []
    if (targetWildcardOwner.length > 0 && eligibleWorkspaceKeys != null) {
        for (const wsKey of eligibleWorkspaceKeys) {
            const prepared = prepareWorkspaceFileScopes(wsKey)
            if (prepared == null) {
                continue
            }
            let hasTargetWc = false
            for (const ctx of prepared.scopes) {
                const snap = ctx.importTable.getScopeImports()
                const targetWcIdx = snap.wildcardPrefixes.indexOf(targetWildcardOwner)
                if (targetWcIdx < 0) {
                    continue
                }
                hasTargetWc = true
                for (let idx = 0; idx < targetWcIdx; idx++) {
                    const wcCand = `${snap.wildcardPrefixes[idx]}.${newName}`
                    if (wcCand !== postRenameQualified && !wildcardProbeMap.has(wcCand)) {
                        wildcardProbeMap.set(wcCand, addProbe(wcCand, ''))
                    }
                }
            }
            if (hasTargetWc) {
                reverseWildcardPreps.push(prepared)
            }
        }
    }

    // Execute ONE batched serialized MVM collision probe call!
    const probeResults = await renameEnvProvider.probeSymbolCollisions(probeRequests)
    if (probeResults == null || probeResults.length !== probeRequests.length) {
        return {
            ok: false,
            status: 'partial',
            reason: 'Failed to run serialized MATLAB which/builtin collision checks via MVM.'
        }
    }
    for (const pr of probeResults) {
        if (pr.error != null) {
            return {
                ok: false,
                status: 'partial',
                reason: `MATLAB collision probe failed for "${pr.candidate}": ${pr.error}`
            }
        }
    }

    // 5b. Check root/package/static destination shadowing from MVM `which(..., '-all')` + `exist(..., 'builtin')`
    const inspectDestinationProbe = (
        probe: SymbolCollisionProbeResult,
        label: string,
        isStaticDest: boolean,
        allowedAncestorSelfPaths?: ReadonlySet<string>
    ): void => {
        if (probe.isBuiltin) {
            emitDestinationConflict(
                'builtin_shadowing',
                targetDefUri,
                `Target name "${label}" shadows a MATLAB built-in function.`
            )
            return
        }
        if (probe.hasLoadedSimulinkModel) {
            emitDestinationConflict(
                'simulink_model_shadowing',
                targetDefUri,
                `Target name "${label}" collides with a loaded Simulink model.`
            )
            return
        }
        for (const rawEntry of probe.entries) {
            const parsed = parseWhichEntry(rawEntry)
            if (parsed.isNotFound) {
                continue
            }
            if (isCaseOnlySelfPath(parsed.fsPath)) {
                continue
            }
            if (
                allowedAncestorSelfPaths != null &&
                parsed.fsPath != null &&
                Array.from(allowedAncestorSelfPaths).some(ancPath => isSamePathOrDescendant(parsed.fsPath as string, ancPath))
            ) {
                continue
            }
            if (parsed.isBuiltin) {
                emitDestinationConflict(
                    'builtin_shadowing',
                    targetDefUri,
                    `Target name "${label}" shadows MATLAB built-in (${rawEntry}).`
                )
                return
            }
            const { relatedUri } = probeLocation(parsed)
            if (parsed.isSimulink) {
                emitDestinationConflict(
                    'simulink_model_shadowing',
                    targetDefUri,
                    `Target name "${label}" collides with Simulink model (${rawEntry}).`,
                    relatedUri
                )
                return
            }
            if (isStaticDest) {
                // Any non-self entry for `Class.newName` or `Sub.newName` (e.g. `+Class/newName.m` namespace precedence!)
                emitDestinationConflict(
                    'namespace_or_path_shadowing',
                    targetDefUri,
                    `Static method destination "${label}" collides with or is shadowed by "${rawEntry}".`,
                    relatedUri
                )
                return
            }
            // For `public_function` / `class`: an unrelated `% OtherClass method` is checked per-caller at Step 7;
            // any top-level file, package member, class constructor, or `@NewName` folder is a direct collision!
            const isClassConstructorMatch = parsed.isClassFolderEntry && parsed.fsPath != null &&
                path.basename(path.dirname(parsed.fsPath)).toLowerCase() === `@${newName.toLowerCase()}`
            // Pre-R2026a: `@NewName` class folders on the path have special precedence over functions!
            if (!envInfo.isR2026aOrLater && isClassConstructorMatch) {
                emitDestinationConflict(
                    'pre_r2026a_class_precedence',
                    targetDefUri,
                    `Destination "${label}" is shadowed by @Class folder "${rawEntry}" under pre-R2026a MATLAB precedence.`,
                    relatedUri
                )
                return
            }
            if (!parsed.isMethod || isClassConstructorMatch) {
                emitDestinationConflict(
                    'path_shadowing',
                    targetDefUri,
                    `Destination "${label}" collides with existing MATLAB symbol on path: "${rawEntry}".`,
                    relatedUri
                )
                return
            }
        }
    }

    const isStaticTarget = target.kind === 'static_method'
    inspectDestinationProbe(probeResults[rootDestProbeIdx], postRenameQualified, isStaticTarget)
    if (pkgRootDestProbeIdx !== rootDestProbeIdx) {
        inspectDestinationProbe(probeResults[pkgRootDestProbeIdx], postRenameQualified, isStaticTarget)
    }
    for (const subProbe of staticSubProbeIndices) {
        inspectDestinationProbe(probeResults[subProbe.idx], subProbe.qualified, true, subProbe.ancestorSelfPaths)
    }

    // Also check `+Class/newName.*` on disk inside workspace folders for static methods and class renames
    // (in case `+Class` is in a sibling workspace root not yet matched by `which` or with an unsaved/case-differing name)
    if (target.kind === 'static_method' && eligibleWorkspaceKeys != null) {
        const expectedClassNamespaces = new Set<string>([
            target.qualifiedClassName,
            ...inheritingSubclasses.map(s => s.qualifiedName)
        ])
        for (const wsKey of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
            if (e?.status !== 'ok' || e.codeInfo == null) {
                continue
            }
            if (expectedClassNamespaces.has(e.codeInfo.package)) {
                const fn = e.codeInfo.globalScopeInfo.functionScopes.get(newName)
                const cls = e.codeInfo.globalScopeInfo.classScope
                if ((fn?.isPublic === true) || (cls?.classdefInfo?.declarationNameId.name === newName)) {
                    emitDestinationConflict(
                        'namespace_precedence_shadowing',
                        e.uri,
                        `Static method "${e.codeInfo.package}.${newName}" would be shadowed by namespace member in "${e.uri}".`,
                        target.classDefUri
                    )
                }
            }
        }
    } else if (target.kind === 'class' && eligibleWorkspaceKeys != null) {
        if (classQualifiedMembers.size > 0) {
            for (const wsKey of eligibleWorkspaceKeys) {
                const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
                if (e?.status !== 'ok' || e.codeInfo == null || e.codeInfo.package !== postRenameQualified) {
                    continue
                }
                for (const memberName of classQualifiedMembers) {
                    const fn = e.codeInfo.globalScopeInfo.functionScopes.get(memberName)
                    const cls = e.codeInfo.globalScopeInfo.classScope
                    if ((fn?.isPublic === true) || (cls?.classdefInfo?.declarationNameId.name === memberName)) {
                        emitDestinationConflict(
                            'namespace_precedence_shadowing',
                            e.uri,
                            `Class member "${postRenameQualified}.${memberName}" would be shadowed by namespace member in "${e.uri}".`,
                            targetDefUri
                        )
                    }
                }
            }
        }
    }

    if (collisions.length > 0) {
        return {
            ok: false,
            status: 'rejected',
            reason: collisions[0].message,
            collisions
        }
    }

    // 5c. Per-caller MathWorks 10-step Function Precedence Order simulation
    const privateDirCache = new Map<string, string | null>()
    const currentDirCache = new Map<string, string | null>()

    const checkPrivateDirShadow = async (callerDir: string): Promise<string | null> => {
        if (callerDir.length === 0) {
            return null
        }
        const k = process.platform === 'win32' ? callerDir.toLowerCase() : callerDir
        if (privateDirCache.has(k)) {
            return privateDirCache.get(k) ?? null
        }
        const hit = await checkDirHasShadowingEntry(path.join(callerDir, 'private'), newName, {
            checkAtClass: false,
            checkPlusPkg: false
        })
        privateDirCache.set(k, hit)
        return hit
    }

    const checkCurrentDirShadow = async (callerDir: string): Promise<string | null> => {
        if (callerDir.length === 0) {
            return null
        }
        // Only check current-folder shadowing if caller lives in a DIFFERENT folder from the target definition
        if (targetDefDir.length > 0 && sameNormalizedPath(callerDir, targetDefDir)) {
            return null
        }
        const k = process.platform === 'win32' ? callerDir.toLowerCase() : callerDir
        if (currentDirCache.has(k)) {
            return currentDirCache.get(k) ?? null
        }
        // On a genuine case-only rename of `@MyClass -> @myClass`, exclude `@MyClass` itself when
        // checking its parent directory so we don't flag our own class folder as a Step 9 shadow
        // (while still catching a real sibling collision like `myClass.m`!).
        let excludeSelfBase: string | undefined
        for (const rOp of plannedRenames) {
            if (isCaseOnlyFsRename(rOp.oldFsPath, rOp.newFsPath) && sameNormalizedPath(path.dirname(rOp.oldFsPath), callerDir)) {
                excludeSelfBase = path.basename(rOp.oldFsPath)
                break
            }
        }
        const hit = await checkDirHasShadowingEntry(callerDir, newName, {
            checkAtClass: true,
            checkPlusPkg: true,
            excludeExactBase: excludeSelfBase
        })
        currentDirCache.set(k, hit)
        return hit
    }

    const findWorkspaceWildcard = (qualified: string): CollisionLocation | undefined =>
        findWildcardCandidate(qualified, wildcardProbeMap, probeResults, isCaseOnlySelfPath)

    // Helper to exclude static and known strictly-private workspace class methods from MVM Step 7 entries
    const isWhichEntryDispatchEligibleMethod = (p: ReturnType<typeof parseWhichEntry>): boolean => {
        if (!p.isMethod || p.isStaticMethod || isCaseOnlySelfPath(p.fsPath)) {
            return false
        }
        if (p.fsPath != null) {
            const directKey = canonicalFileKey(toCanonicalFileUri(p.fsPath))
            const directRes = isWorkspaceClassEntryMethodDispatchEligible(directKey)
            if (directRes != null) {
                return directRes
            }
            // `@Class/method.m`: check associated `@Class/Class.m`
            const parentBase = path.basename(path.dirname(p.fsPath))
            if (parentBase.startsWith('@')) {
                const classDefFs = path.join(path.dirname(p.fsPath), `${parentBase.slice(1)}.m`)
                const folderRes = isWorkspaceClassEntryMethodDispatchEligible(
                    canonicalFileKey(toCanonicalFileUri(classDefFs))
                )
                if (folderRes != null) {
                    return folderRes
                }
            }
        }
        if (p.methodClassName != null) {
            const matches = workspaceClassKeysByQualifiedName.get(p.methodClassName)
            if (matches != null && matches.length === 1) {
                const nameRes = isWorkspaceClassEntryMethodDispatchEligible(matches[0])
                if (nameRes != null) {
                    return nameRes
                }
            }
        }
        return true
    }

    const findDispatchMethod = (entries: readonly string[], primitiveOnly: boolean): DispatchMethod | undefined => {
        for (const raw of entries) {
            const entry = parseWhichEntry(raw)
            if (!isWhichEntryDispatchEligibleMethod(entry)) {
                continue
            }
            if (primitiveOnly && !/%\s*(?:double|single|char|string|logical|cell|struct)\s+method\b/i.test(raw)) {
                continue
            }
            return { detail: raw, location: probeLocation(entry) }
        }
        return undefined
    }

    for (const caller of callerPreps) {
        const callerBaseName = path.basename(caller.fsPath.length > 0 ? caller.fsPath : caller.uri)
        const importAnalysis = getWorkspaceImportAnalysis(caller)
        const importProjection = importAnalysis.projection

        // Emit direct same-scope import clashes first at the pre-existing import's identifier.
        for (const ctx of caller.scopes) {
            const proposed = importProjection.get(ctx.scope)?.proposed
            if (proposed?.kind === 'disputed' && proposed.competingItem.components.length > 0) {
                const item = proposed.competingItem
                emitBindingConflict(
                    'explicit_import',
                    item.uri,
                    item.components[item.components.length - 1].range,
                    bindingConflictMessage('explicit_import', oldName, newName, targetUri, ctx, item.qualifiedName)
                )
            }
        }

        // Second pass over caller scopes: R2019b+ same-scope exact-import legality + reverse exact-import capture
        let variableBindings: ReadonlyMap<MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, Range> | undefined
        for (const ctx of caller.scopes) {
            const proj = importProjection.get(ctx.scope)
            if (proj?.introducesDirectImport === true && envInfo.isR2019bOrLater) {
                if (collectOwnScopeBoundVariables(ctx.scope, caller.sourceIndex).has(newName) && caller.sourceIndex != null) {
                    variableBindings ??= resolveScopeVariableBindings(caller.scopes, caller.sourceIndex, newName)
                    const variableRange = variableBindings.get(ctx.scope)
                    if (variableRange != null) {
                        emitBindingConflict('variable', caller.uri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
                    }
                }
                if (ctx.scope instanceof MatlabFunctionScopeInfo) {
                    const nestedFn = ctx.scope.functionScopes.get(newName)
                    if (nestedFn?.functionScopeInfo != null) {
                        emitBindingConflict(
                            'nested_function',
                            caller.uri,
                            nestedFn.functionScopeInfo.declarationNameId.range,
                            bindingConflictMessage('nested_function', oldName, newName, targetUri, ctx)
                        )
                    }
                }
            }
            if (proj?.introducesEffectiveImport === true) {
                const step12 = importAnalysis.resolve(ctx)
                if (step12.winner === 'exact_import' && step12.qualifiedName === postRenameQualified) {
                    const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                    for (const refRange of uneditedBareRanges) {
                        emitSiteConflict(
                            'step2_import_hijack',
                            caller.uri,
                            refRange,
                            `Renaming import to "${postRenameQualified}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }
            }
            // Under MATLAB Function Precedence Step 4, a non-packaged primary function (`foo.m -> bar.m`)
            // outranks wildcard imports (R2019b+), `private/` functions, and object methods inside its own
            // defining file (primary, nested, and local functions). Block if any unedited bare call to
            // `newName` exists in a scope where `newName` is not already shadowed by Steps 1-3 (or pre-R2019b wildcard).
            if (
                target.kind === 'public_function' &&
                targetPackage.length === 0 &&
                canonicalFileKey(caller.uri) === canonicalFileKey(targetDefUri)
            ) {
                const step12 = importAnalysis.resolve(ctx)
                const shadowedByHigherStep =
                    step12.winner !== 'none' ||
                    hasNestedFunctionInScopeChain(ctx, newName) ||
                    (!envInfo.isR2019bOrLater && ctx.importTable.getScopeImports().wildcardPrefixes.some(prefix =>
                        findWorkspaceWildcard(`${prefix}.${newName}`) != null
                    ))
                if (!shadowedByHigherStep) {
                    const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
                    for (const refRange of uneditedBareRanges) {
                        emitSiteConflict(
                            'shadows_bare_reference',
                            caller.uri,
                            refRange,
                            `Renaming primary function "${oldName}" to "${newName}" would cause Step 4 primary-function precedence to hijack existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                        )
                    }
                }
            }
        }

        // Simulate MathWorks 10-step Function Precedence Order at EVERY edited site in this caller!
        for (const edit of caller.edits) {
            const loc = edit.location
            // Declarations, imports, layout string literals, and meta-class expressions do not resolve via bare call precedence
            if (edit.role === 'declaration' || edit.role === 'import' || edit.role === 'metaclass' || edit.role === 'layout') {
                continue
            }
            // Classdef `baseClasses` (`classdef Sub < OldClass`) resolves via direct qualified path, not local call precedence
            const classdefInfo = caller.codeInfo.globalScopeInfo.classScope?.classdefInfo
            if (classdefInfo?.baseClasses.some(bc => isPositionWithinRange(loc.range.start, bc.range)) === true) {
                continue
            }

            // If the site is preceded by `.` (e.g. `pkg.oldFn`, `pkg.OldClass.fn`, `Class.oldStatic`),
            // it is a qualified segment, NOT a bare leading identifier — destination probes already verified it!
            if (isPrecededByMemberDot(caller.sourceIndex, loc.range)) {
                continue
            }

            const ctx = findEnclosingValidatorScope(caller.scopes, loc.range.start)

            // STEPS 1 & 2: Lexical Variables vs Explicit (exact) `import` statements (`import pkg.foo`)
            const step12 = importAnalysis.resolve(ctx)
            if (step12.winner === 'variable') {
                emitSiteConflict(
                    'step1_variable_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, renamed reference "${newName}" would be captured by variable "${newName}" (Step 1).`
                )
                continue
            }
            if (step12.winner === 'exact_import') {
                if (step12.qualifiedName === postRenameQualified) {
                    // Exact import legally outranks Steps 3-10 -> preserves exact resolution!
                    continue
                }
                emitSiteConflict(
                    'step2_exact_import_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, explicit import "${step12.qualifiedName}" would capture "${newName}" (Step 2).`
                )
                continue
            }
            if (step12.winner === 'disputed') {
                continue
            }

            // Pre-R2019b: Wildcard imports outrank nested functions (Step 3) and local functions (Step 4)!
            if (!envInfo.isR2019bOrLater) {
                const wcPre = evaluateOrderedWildcardImportStep(
                    ctx, loc, caller.uri, callerBaseName, postRenameQualified, findWorkspaceWildcard
                )
                if (wcPre === 'resolved' || wcPre === 'captured') {
                    continue
                }
            }

            // STEP 3: Nested functions
            if (hasNestedFunctionInScopeChain(ctx, newName)) {
                emitSiteConflict(
                    'step3_nested_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, nested function "${newName}" would capture "${newName}" (Step 3).`
                )
                continue
            }

            // STEP 4: Local functions
            const isDefiningFile = canonicalFileKey(caller.uri) === canonicalFileKey(targetDefUri)
            if (hasLocalFunctionInFile(caller.codeInfo, newName, isDefiningFile ? oldName : undefined)) {
                emitSiteConflict(
                    'step4_local_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, local function "${newName}" would capture "${newName}" (Step 4).`
                )
                continue
            }

            // STEP 5 (R2019b+): Wildcard `import` statements (`import pkg.*`)
            if (envInfo.isR2019bOrLater) {
                const wcPost = evaluateOrderedWildcardImportStep(
                    ctx, loc, caller.uri, callerBaseName, postRenameQualified, findWorkspaceWildcard
                )
                if (wcPost === 'resolved' || wcPost === 'captured') {
                    continue
                }
            }

            // STEP 6: `private/` functions (caller folder or `@Class/private/`)
            const privateHit = await checkPrivateDirShadow(caller.dirPath)
            if (privateHit != null) {
                emitSiteConflict(
                    'step6_private_function_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, private function "${path.basename(privateHit)}" would capture "${newName}" (Step 6).`,
                    toCanonicalFileUri(privateHit)
                )
                continue
            }

            // STEP 7: Object functions (methods dispatched via argument class types / `@Class` methods)
            const argClass = classifyBareCallArgumentsForObjectDispatch(caller.sourceIndex, loc.range)
            const callerProbeIdx = callerDirProbeMap.get(caller.fileKey)
            const callerProbe = callerProbeIdx != null ? probeResults[callerProbeIdx] : undefined
            if (argClass === 'may_pass_object') {
                const method = findDispatchMethod(callerProbe?.entries ?? [], false) ?? firstDispatchClass
                if (method != null) {
                    emitSiteConflict(
                        'step7_object_function_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, bare call with arguments could dispatch to object method (${method.detail}) instead of "${postRenameQualified}" (Step 7).`,
                        method.location.relatedUri
                    )
                    continue
                }
            } else if (argClass === 'primitive_only') {
                // Primitive literals (double/char/string/logical/cell) can still dispatch to @double/@char/@string/@logical methods
                const method = findDispatchMethod(callerProbe?.entries ?? [], true)
                if (method != null) {
                    emitSiteConflict(
                        'step7_object_function_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, bare call with literal arguments could dispatch to primitive method (${method.detail}) instead of "${postRenameQualified}" (Step 7).`,
                        method.location.relatedUri
                    )
                    continue
                }
            }

            // STEP 8: Loaded Simulink models
            if (callerProbe?.hasLoadedSimulinkModel === true) {
                emitSiteConflict(
                    'step8_simulink_model_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, loaded Simulink model "${newName}" would capture "${newName}" (Step 8).`
                )
                continue
            }

            // STEP 9: Current folder (caller's directory for same-folder `.m`/`.p`/`.mlx`/`@Class`/`+pkg`)
            const curDirHit = await checkCurrentDirShadow(caller.dirPath)
            if (curDirHit != null) {
                emitSiteConflict(
                    'step9_current_folder_capture',
                    caller.uri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, same-folder entry "${path.basename(curDirHit)}" would capture "${newName}" (Step 9).`,
                    toCanonicalFileUri(curDirHit)
                )
                continue
            }

            // STEP 10: Remaining MATLAB path (built-ins, path order, release-aware `@Class` precedence)
            if (callerProbe != null) {
                if (callerProbe.isBuiltin) {
                    emitSiteConflict(
                        'step10_builtin_capture',
                        caller.uri,
                        loc.range,
                        `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB built-in "${newName}" would capture "${newName}" (Step 10).`
                    )
                    continue
                }
                for (const rawEntry of callerProbe.entries) {
                    const parsed = parseWhichEntry(rawEntry)
                    if (parsed.isNotFound || isCaseOnlySelfPath(parsed.fsPath)) {
                        continue
                    }
                    if (parsed.isBuiltin) {
                        emitSiteConflict(
                            'step10_builtin_capture',
                            caller.uri,
                            loc.range,
                            `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB built-in (${rawEntry}) would capture "${newName}" (Step 10).`
                        )
                        break
                    }
                    const isClassCtor = parsed.isClassFolderEntry && parsed.fsPath != null &&
                        path.basename(path.dirname(parsed.fsPath)).toLowerCase() === `@${newName.toLowerCase()}`
                    const { relatedUri } = probeLocation(parsed)
                    if (!envInfo.isR2026aOrLater && isClassCtor) {
                        emitSiteConflict(
                            'pre_r2026a_class_precedence',
                            caller.uri,
                            loc.range,
                            `At ${callerBaseName}:${loc.range.start.line + 1}, @Class folder "${rawEntry}" would capture "${newName}" under pre-R2026a precedence (Step 10).`,
                            relatedUri
                        )
                        break
                    }
                    if (!parsed.isMethod || isClassCtor) {
                        emitSiteConflict(
                            'step10_path_capture',
                            caller.uri,
                            loc.range,
                            `At ${callerBaseName}:${loc.range.start.line + 1}, MATLAB path entry "${rawEntry}" would capture "${newName}" (Step 10).`,
                            relatedUri
                        )
                        break
                    }
                }
            }
        }
    }

    // 5d. Reverse wildcard-import capture check: if renaming `pkg.oldName -> pkg.newName` (or `Class.oldStatic -> Class.newStatic`),
    //     check every indexed workspace file that already has `import pkg.*` (or `import Class.*`) to ensure we do NOT
    //     silently hijack an existing unedited bare `newName` call in that scope (stopping if an earlier wildcard wins)!
    //     Uses the SAME per-scope lexical winners and unedited-reference ranges as 5c so an effective exact import
    //     always wins over a wildcard without rescanning mixed-import scopes.
    for (const rwPrep of reverseWildcardPreps) {
        const wsCodeInfo = rwPrep.codeInfo
        const wsSource = rwPrep.sourceIndex
        const wsScopes = rwPrep.scopes
        const importAnalysis = getWorkspaceImportAnalysis(rwPrep)
        const importProjection = importAnalysis.projection
        for (const ctx of wsScopes) {
            const snap = ctx.importTable.getScopeImports()
            const targetWcIdx = snap.wildcardPrefixes.indexOf(targetWildcardOwner)
            if (targetWcIdx < 0) {
                continue
            }
            const proj = importProjection.get(ctx.scope)
            const step12 = importAnalysis.resolve(ctx)
            if (step12.winner === 'disputed') {
                continue
            }
            const uneditedBareRanges = importAnalysis.getUneditedBareReferences(ctx)
            if (
                proj?.introducesEffectiveImport === true &&
                step12.winner === 'exact_import' &&
                step12.qualifiedName === postRenameQualified
            ) {
                // A renamed exact import (Step 2) outranks this scope's wildcard import (Step 5):
                // select the exact-import hijack cause once per call site in both import orders.
                for (const refRange of uneditedBareRanges) {
                    emitSiteConflict(
                        'step2_import_hijack',
                        rwPrep.uri,
                        refRange,
                        `Renaming import to "${postRenameQualified}" would capture existing bare reference "${newName}" at line ${refRange.start.line + 1}.`
                    )
                }
                continue
            }
            const earlierWildcardWins = snap.wildcardPrefixes
                .slice(0, targetWcIdx)
                .some(earlierPrefix => findWorkspaceWildcard(`${earlierPrefix}.${newName}`) != null)
            // Check if higher precedence steps (or an earlier winning wildcard import) already shadow `newName` in this scope.
            // Uses own/shared scope variables (NOT unshared outer variables!) so nested `newName()`
            // calls with `import pkg.*` are never skipped; pre-R2019b wildcards outrank nested/local fns.
            const ownVars = collectOwnScopeBoundVariables(ctx.scope, wsSource)
            if (
                ownVars.has(newName) ||
                proj?.hasEffectiveExactImport === true ||
                earlierWildcardWins ||
                (
                    envInfo.isR2019bOrLater &&
                    (hasNestedFunctionInScopeChain(ctx, newName) || hasLocalFunctionInFile(wsCodeInfo, newName))
                )
            ) {
                continue
            }
            for (const refRange of uneditedBareRanges) {
                emitSiteConflict(
                    'step5_wildcard_reverse_capture',
                    rwPrep.uri,
                    refRange,
                    `Renaming to "${postRenameQualified}" would hijack existing bare call "${newName}" via "import ${targetWildcardOwner}.*" at ${path.basename(tryGetNormalizedFsPath(rwPrep.uri) ?? rwPrep.uri)}:${refRange.start.line + 1}.`
                )
            }
        }
    }

    if (collisions.length > 0) {
        return {
            ok: false,
            status: 'rejected',
            reason: collisions[0].message,
            collisions
        }
    }

    return { ok: true, ...(expectedAbsentPath != null ? { expectedAbsentPath } : {}) }
}
