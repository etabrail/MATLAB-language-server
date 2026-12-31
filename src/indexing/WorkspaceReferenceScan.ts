// Copyright 2026 The MathWorks, Inc.

import ReadLeases from '../lifecycle/ReadLeases'
import * as fs from 'fs/promises'
import * as path from 'path'
import { ErrorCodes, Location, Position, ResponseError } from 'vscode-languageserver'
import { MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo } from './FileInfoIndex'
import { ReferenceOccurrenceCollector, referenceLocationKey } from './ReferenceOccurrences'
import MatlabRunResolver, { BARE_SCRIPT_NAME_RE } from './MatlabRunResolver'
import { isDirectoryPath, resolveExpressionFileOnly } from './ExpressionFileResolver'
import type { PathResolutionResult } from '../providers/navigation/PathResolver'
import { canonicalFileKey, isInPrivateFolder, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import {
    ActiveImportsSnapshot,
    EMPTY_SCOPE_IMPORT_TABLE,
    isTransposeQuote,
    parsePersistentDeclarations,
    skipDoubleQuotedString,
    skipSingleQuotedCharVector,
    ScopeImportTable,
    ScopedVisitContext,
    SourceIndex
} from './MatlabSourceRecovery'
import {
    collectFolderSymbolInventory,
    FileDynamicDispatchAnalysis,
    capturedDirectCall,
    verifyAddpathMutation
} from './DynamicDispatchAnalyzer'
import { ClassNameResolutionDeps } from './StaticReceiverTypeResolver'
import {
    boundStartup,
    capturedErrorHandler,
    independentStartup,
    indexedTestSelection
} from './ScopedExecution'
import { scanTestMethodFiles } from './TestMethodReferences'
import { RequestType } from './SymbolSearchService'
import { isPositionLessThanOrEqualTo, isPositionGreaterThan } from '../utils/PositionUtils'
import {
    TestMethodTargetDescriptor,
    TargetDescriptor,
    WorkspaceTargetDescriptor,
    StaticMethodTargetDescriptor,
    isStaticMethodTarget
} from './ReferenceTarget'
import type { UnresolvedCandidateInfo, CrossFileReferencesDependencies } from './ReferenceSearchTypes'
import { needsDispatchScan, prepareReferenceFiles, PreparedFile } from './ReferenceFiles'
import { indexedPrivateFunction, RunBindingSuppressionContext } from './ReferenceBindings'
import { StaticMatchClassDescriptor, StaticInheritanceContext } from './StaticMethodInheritance'
import {
    CandidateToVerify,
    collectCandidatesForFile,
    collectTargetLeadingNamesForScope,
    buildStringDispatchCandidates
} from './ReferenceCandidates'

interface ScanResult {
    readonly occurrences: ReferenceOccurrenceCollector
    readonly unresolvedCandidates: UnresolvedCandidateInfo[]
    readonly extraFailedFiles: string[]
}

/**
 * Checks whether `pos` lies inside a MATLAB loop (`for`, `parfor`, `while`) within `scope`.
 * Conservatively returns `true` when `sourceIndex` is unavailable or lexical nesting is ambiguous.
 */
function isPositionInsideLoop (
    sourceIndex: SourceIndex | null,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    pos: Position
): boolean {
    if (sourceIndex == null) {
        return true
    }
    const text = sourceIndex.text
    const startOffset = scope instanceof MatlabFunctionScopeInfo
        ? sourceIndex.positionToOffset(scope.range.start)
        : 0
    const targetOffset = sourceIndex.positionToOffset(pos)
    if (targetOffset <= startOffset) {
        return false
    }

    const blockStack: string[] = []
    let parenDepth = 0
    let bracketDepth = 0
    let braceDepth = 0
    let i = startOffset

    const isIdentChar = (ch: string | undefined): boolean => ch != null && /[A-Za-z0-9_]/.test(ch)

    while (i < targetOffset) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(targetOffset, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(targetOffset, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            // Handle block comments `%{ ... %}` and line comments
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const lineEnd = text.indexOf('\n', i)
            const endIdx = lineEnd < 0 ? text.length : lineEnd
            if (text.slice(lineStart, endIdx).trim() === '%{') {
                let depth = 1
                i = endIdx + 1
                while (i < text.length && depth > 0) {
                    const nextNl = text.indexOf('\n', i)
                    const nlEnd = nextNl < 0 ? text.length : nextNl
                    const trimmedLine = text.slice(i, nlEnd).trim()
                    if (trimmedLine === '%{') {
                        depth += 1
                    } else if (trimmedLine === '%}') {
                        depth -= 1
                    }
                    i = nlEnd + 1
                }
            } else {
                i = endIdx + 1
            }
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i)
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        if (ch === '(') {
            parenDepth += 1
            i += 1
            continue
        }
        if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1)
            i += 1
            continue
        }
        if (ch === '[') {
            bracketDepth += 1
            i += 1
            continue
        }
        if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1)
            i += 1
            continue
        }
        if (ch === '{') {
            braceDepth += 1
            i += 1
            continue
        }
        if (ch === '}') {
            braceDepth = Math.max(0, braceDepth - 1)
            i += 1
            continue
        }
        if (/[A-Za-z]/.test(ch) && !isIdentChar(text[i - 1])) {
            // Skip member names preceded by `.`
            let dotPos = i - 1
            while (dotPos >= startOffset && (text[dotPos] === ' ' || text[dotPos] === '\t')) {
                dotPos -= 1
            }
            const precededByDot = dotPos >= startOffset && text[dotPos] === '.'
            let endWord = i + 1
            while (endWord < text.length && isIdentChar(text[endWord])) {
                endWord += 1
            }
            const word = text.slice(i, endWord)
            if (!precededByDot && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                if (
                    word === 'for' ||
                    word === 'parfor' ||
                    word === 'while' ||
                    word === 'if' ||
                    word === 'switch' ||
                    word === 'try' ||
                    word === 'spmd' ||
                    word === 'function' ||
                    word === 'classdef' ||
                    word === 'properties' ||
                    word === 'methods' ||
                    word === 'events' ||
                    word === 'enumeration' ||
                    word === 'arguments'
                ) {
                    blockStack.push(word)
                } else if (word === 'end') {
                    if (blockStack.length > 0) {
                        blockStack.pop()
                    }
                }
            }
            i = endWord
            continue
        }
        i += 1
    }

    return blockStack.some(k => k === 'for' || k === 'parfor' || k === 'while')
}

function collectScopeDefinedVariables (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[] = []
): Set<string> {
    const vars = new Set<string>()
    const collectFrom = (s: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): void => {
        for (const g of s.globals.keys()) {
            vars.add(g)
        }
        if (s instanceof MatlabFunctionScopeInfo) {
            for (const a of s.inputArgs) {
                vars.add(a)
            }
            for (const o of s.outputArgs) {
                vars.add(o)
            }
            if (sourceIndex != null) {
                for (const p of parsePersistentDeclarations(sourceIndex, s).keys()) {
                    vars.add(p)
                }
            }
        }
        for (const [vName, vInfo] of s.variables.entries()) {
            if (vInfo.definitions.length > 0) {
                vars.add(vName)
            }
        }
    }
    for (const parent of parentFunctionScopes) {
        collectFrom(parent)
    }
    collectFrom(scope)
    return vars
}

/**
 * Collects caller variables that can actually exist in the caller's workspace AT `runPos`.
 * When `insideLoop` is false, local variable definitions strictly AFTER `runPos` are excluded
 * (so e.g. `scenario = aa.scenario.compile(...)` at line 47 cannot leak into `run(startup.m)` at line 14).
 */
function collectCallerVariablesAtRunPoint (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    runPos: Position,
    sourceIndex: SourceIndex | null,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[],
    insideLoop: boolean
): Set<string> {
    if (insideLoop) {
        return collectScopeDefinedVariables(scope, sourceIndex, parentFunctionScopes)
    }
    const vars = new Set<string>()
    // Parent scopes (shared nested variables) are conservatively included in full
    for (const parent of parentFunctionScopes) {
        for (const v of collectScopeDefinedVariables(parent, sourceIndex)) {
            vars.add(v)
        }
    }
    for (const g of scope.globals.keys()) {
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
    for (const [vName, vInfo] of scope.variables.entries()) {
        for (const def of vInfo.definitions) {
            if (isPositionLessThanOrEqualTo(def.range.start, runPos)) {
                vars.add(vName)
                break
            }
        }
    }
    return vars
}

/**
 * Collects all leading identifier names actually referenced in a script's global body.
 */
function collectScriptReferencedLeadingNames (
    codeInfo: MatlabCodeInfo,
    dynamic: FileDynamicDispatchAnalysis
): Set<string> {
    const names = new Set<string>()
    const globalScope = codeInfo.globalScopeInfo
    for (const refInfo of globalScope.functionOrUnboundReferences.values()) {
        for (const ref of refInfo.references) {
            if (ref.components.length > 0 && ref.components[0].name.length > 0) {
                names.add(ref.components[0].name)
            }
        }
    }
    for (const [varName, varInfo] of globalScope.variables.entries()) {
        if (varInfo.references.length > 0) {
            names.add(varName)
        }
    }
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const first = classRef.name.split('.')[0]
            if (first.length > 0) {
                names.add(first)
            }
        }
    }
    for (const call of dynamic.stringDispatchCalls) {
        if (call.scopeKey !== 'global') {
            continue
        }
        for (const lt of call.literalTargets) {
            if (lt.components.length > 0 && lt.components[0].name.length > 0) {
                names.add(lt.components[0].name)
            }
        }
    }
    return names
}

async function resolveRunTargetScriptKey (
    runCall: FileDynamicDispatchAnalysis['runCalls'][number],
    callerUri: string,
    effectiveEligibleKeys: ReadonlySet<string>,
    deps: CrossFileReferencesDependencies,
    effectiveCwd: string | null = null,
    hasCdInScope: boolean = false,
    isNestedScriptCwd: boolean = false
): Promise<{ status: 'resolved', scriptKey: string, scriptUri: string } | { status: 'unresolved', reason: string }> {
    const runResolver = new MatlabRunResolver({
        pathResolver: deps.pathResolver,
        lookupEntry: (_uri: string, canonicalKey: string) =>
            effectiveEligibleKeys.has(canonicalKey)
                ? deps.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
                : undefined,
        isUriInWorkspace: () => true,
        allowExternal: false,
        requireCommittedSourceEvidence: false
    })
    const resolution = await runResolver.resolve(runCall, {
        callerUri,
        synchronizedWorkingDirectory: effectiveCwd,
        isNestedScript: isNestedScriptCwd,
        hasCdInScope
    })
    if (resolution.status === 'local') {
        return {
            status: 'resolved',
            scriptKey: resolution.canonicalKey,
            scriptUri: resolution.uri
        }
    }
    if (resolution.status === 'external') {
        return {
            status: 'unresolved',
            reason: `Target of ${runCall.expression} is outside the indexed workspace.`
        }
    }
    return resolution
}

/**
 * A TestClassSetup path is live for the test methods. Its matching teardown
 * ends that lifetime. Require a single possible provider for this qualified
 * function, including other paths outside the workspace. References are still
 * individually bound in their original caller context below.
 */
async function verifyTestPackageRoot (
    root: string,
    target: Extract<TargetDescriptor, { kind: 'public_function' }>,
    entries: ReadonlySet<string>,
    active: readonly string[]
): Promise<boolean> {
    const folders = target.qualifiedName.split('.').slice(0, -1).map(name => '+' + name)
    const relative = path.join(...folders, target.name + '.m')
    if (canonicalFileKey(path.join(root, relative)) !== target.canonicalDefKey) return false
    const canonicalRoot = canonicalFileKey(root)
    if (!active.some(dir => canonicalFileKey(dir) === canonicalRoot)) return false
    const suffix = '/' + relative.replace(/\\/g, '/').toLowerCase()
    for (const key of entries) {
        if (key !== target.canonicalDefKey && key.replace(/\\/g, '/').toLowerCase().endsWith(suffix)) return false
    }
    if (!(await verifyAddpathMutation([root], 'begin', active)).safe) return false
    // A second package root can capture the name after teardown, even when
    // addpath leaves the initial order unchanged.
    for (const dir of active) {
        if (canonicalFileKey(dir) === canonicalRoot) continue
        try {
            await fs.access(path.join(dir, folders[0]))
            return false
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
        }
    }
    return true
}

// Only these inputs affect resolution. Keep ambiguity, roles and locations per site.
function sameLookup (a: CandidateToVerify, b: CandidateToVerify): boolean {
    return a.uri === b.uri && a.scopeKey === b.scopeKey &&
        a.directSameFileMatch === b.directSameFileMatch && a.expectedTargetKey === b.expectedTargetKey &&
        a.resolveExpressions.length === b.resolveExpressions.length &&
        a.resolveExpressions.every((expr, i) => expr === b.resolveExpressions[i])
}

/** The first resolved expression decides whether the site refers to this target. */
async function resolveCandidate (
    candidate: CandidateToVerify,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    deps: Pick<CrossFileReferencesDependencies, 'fileInfoIndex' | 'trackedView' | 'pathResolver'>,
    checkDirectory: typeof isDirectoryPath,
    privateTargets: Map<string, string | null>,
    batch: PathResolutionResult[] | undefined,
    offset: number
): Promise<'match' | 'other' | 'unresolved'> {
    if (candidate.directSameFileMatch) return 'match'

    for (const expr of candidate.resolveExpressions) {
        if (target.kind === 'public_function' && expr === target.name) {
            const caller = tryGetNormalizedFsPath(candidate.uri)
            if (caller != null) {
                const folder = path.dirname(caller)
                let key = privateTargets.get(folder)
                if (key === undefined) {
                    const helper = indexedPrivateFunction(expr, candidate.uri, deps)
                    key = helper != null ? canonicalFileKey(helper.info.uri) : null
                    privateTargets.set(folder, key)
                }
                if (key != null) return key === candidate.expectedTargetKey ? 'match' : 'other'
            }
        }

        // Retry batch errors individually as before. A resolver without batching uses the same path.
        const cached = batch?.[offset++]
        const res = cached == null || cached.status === 'error'
            ? await deps.pathResolver.resolvePath(expr, candidate.uri, '')
            : cached
        if (res.status === 'error') {
            throw new ResponseError(
                ErrorCodes.InternalError,
                `PathResolver failed while verifying "${expr}" from "${candidate.uri}": ${res.message}`
            )
        }
        if (res.status === 'resolved' && !await checkDirectory(res.fsPath)) {
            return res.canonicalKey === candidate.expectedTargetKey ? 'match' : 'other'
        }
    }
    return 'unresolved'
}

export async function verifyAndScanEntries (
    entryKeySet: ReadonlySet<string>,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor | TestMethodTargetDescriptor,
    deps: CrossFileReferencesDependencies,
    skippedKeys: ReadonlySet<string>,
    staticInheritance?: StaticInheritanceContext
): Promise<ScanResult> {
    const occurrences = new ReferenceOccurrenceCollector()
    const unresolvedCandidates: UnresolvedCandidateInfo[] = []
    const allCandidates: CandidateToVerify[] = []
    const capturedInvocations = new Map<string, UnresolvedCandidateInfo[]>()

    if (staticInheritance != null) {
        unresolvedCandidates.push(...staticInheritance.hierarchyIssues)
    }

    const staticMatchClasses: readonly StaticMatchClassDescriptor[] =
        isStaticMethodTarget(target)
            ? (staticInheritance?.matchClasses ?? [{
                    canonicalClassDefKey: target.canonicalClassDefKey,
                    className: target.className,
                    packageName: target.packageName,
                    qualifiedClassName: target.qualifiedClassName
                }])
            : []
    const externalStaticMatchClasses = staticInheritance?.externalMatchClasses ?? []
    const targetDisplayName = isStaticMethodTarget(target)
        ? `${target.qualifiedClassName}.${target.memberName}`
        : (target.kind === 'test_method'
                ? `${target.qualifiedClassName}.${target.name}`
                : target.qualifiedName)
    // Script execution and directory changes affect the file that owns
    // the declaration. Public static and test methods use the class file.
    const binding = target.kind === 'public_function'
        ? target
        : ((target.kind === 'static_method' || target.kind === 'test_method')
                ? {
                        name: target.className,
                        qualifiedName: target.qualifiedClassName,
                        defUri: target.classDefUri,
                        canonicalDefKey: target.kind === 'static_method' ? target.canonicalClassDefKey : target.canonicalDefKey
                    }
                : undefined)
    const targetLeadingNamesCache = new WeakMap<ActiveImportsSnapshot, ReadonlySet<string>>()
    const getTargetLeadingNames = (activeImports: ActiveImportsSnapshot): ReadonlySet<string> => {
        const cached = targetLeadingNamesCache.get(activeImports)
        if (cached != null) {
            return cached
        }
        const names = collectTargetLeadingNamesForScope(target, staticMatchClasses, activeImports)
        targetLeadingNamesCache.set(activeImports, names)
        return names
    }

    const { preparedByKey, dispatchFiles, extraFailedFiles } = await prepareReferenceFiles(
        entryKeySet, skippedKeys, binding?.canonicalDefKey, deps
    )

    // Phase 2: Resolve `run(...)` calls, analyze bidirectional variable injection & path mutations (Pass 5)
    const scriptInjectedVarsAfterRunByScope = new Map<string, Array<{ varName: string, afterPos: Position }>>()
    const callerInjectedVarsByScriptKey = new Map<string, Set<string>>()
    const unresolvedRunOrEvalAfterByScope = new Map<string, Position[]>()
    // Track per-scope injected variables from earlier `run(...)` calls to validate later `addpath(v)` / `run(v)`
    const earlierRunStateByScope = new Map<string, Array<{ afterPos: Position, injectedVars: ReadonlySet<string> | 'all' }>>()

    const addEarlierRunState = (scopeId: string, afterPos: Position, injectedVars: ReadonlySet<string> | 'all'): void => {
        let list = earlierRunStateByScope.get(scopeId)
        if (list == null) {
            list = []
            earlierRunStateByScope.set(scopeId, list)
        }
        list.push({ afterPos, injectedVars })
    }

    const addUnresolvedRunOrEvalAfter = (scopeId: string, pos: Position): void => {
        let list = unresolvedRunOrEvalAfterByScope.get(scopeId)
        if (list == null) {
            list = []
            unresolvedRunOrEvalAfterByScope.set(scopeId, list)
        }
        list.push(pos)
    }

    interface TransitiveScriptNode {
        readonly key: string
        readonly uri: string
        readonly importTable: ScopeImportTable
        readonly referencedLeadingNames: ReadonlySet<string>
    }

    interface SuccessfulTransitiveScriptInfo {
        readonly ok: true
        readonly vars: ReadonlySet<string>
        readonly scripts: readonly TransitiveScriptNode[]
    }

    const transitiveScriptInfoCache = new Map<string, SuccessfulTransitiveScriptInfo>()
    const collectTransitiveScriptInfo = async (
        scriptKey: string,
        visiting: Set<string>
    ): Promise<SuccessfulTransitiveScriptInfo | { ok: false, reason: string }> => {
        if (visiting.has(scriptKey)) {
            return { ok: false, reason: 'Recursive run(...) cycle between MATLAB scripts cannot be statically verified.' }
        }
        const cached = transitiveScriptInfoCache.get(scriptKey)
        if (cached != null) {
            return cached
        }
        const scriptPrep = preparedByKey.get(scriptKey)
        if (scriptPrep == null) {
            return { ok: false, reason: 'Resolved run(...) script is not available in the workspace index.' }
        }
        if (scriptPrep.dynamic.hasGlobalScriptClearOrLoad) {
            return { ok: false, reason: `Resolved run(...) script "${scriptPrep.uri}" invokes clear/load and cannot be statically verified.` }
        }
        const globalCtx = scriptPrep.ownedScopes.find(s => s.scopeKey === 'global')
        const vars = collectScopeDefinedVariables(scriptPrep.codeInfo.globalScopeInfo, scriptPrep.sourceIndex)
        const scripts: TransitiveScriptNode[] = [{
            key: scriptKey,
            uri: scriptPrep.uri,
            importTable: globalCtx?.importTable ?? EMPTY_SCOPE_IMPORT_TABLE,
            referencedLeadingNames: collectScriptReferencedLeadingNames(scriptPrep.codeInfo, scriptPrep.dynamic)
        }]

        const scriptFsPath = tryGetNormalizedFsPath(scriptPrep.uri)
        // MATLAB's `run` temporarily changes CWD to the executed script's folder while running it
        const scriptCwd = scriptFsPath != null ? path.dirname(scriptFsPath) : null
        const scriptHasCd = scriptPrep.dynamic.scopesWithCd.has('global')

        // Track ordered run taint inside the script so `p = 'a.m'; run('mutate.m'); run(p);` fails closed!
        const sortedNestedRuns = scriptPrep.dynamic.runCalls
            .filter(r => r.scopeKey === 'global')
            .sort((a, b) =>
                a.range.start.line !== b.range.start.line
                    ? a.range.start.line - b.range.start.line
                    : a.range.start.character - b.range.start.character
            )
        const earlierNestedRuns: Array<{ afterPos: Position, injectedVars: ReadonlySet<string> }> = []

        visiting.add(scriptKey)
        for (const nestedRun of sortedNestedRuns) {
            let nestedTainted = false
            for (const pr of earlierNestedRuns) {
                if (isPositionGreaterThan(nestedRun.range.start, pr.afterPos)) {
                    for (const rv of nestedRun.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            nestedTainted = true
                            break
                        }
                    }
                    if (nestedTainted) {
                        break
                    }
                }
            }
            if (nestedTainted) {
                visiting.delete(scriptKey)
                return {
                    ok: false,
                    reason: `Nested ${nestedRun.expression} inside "${scriptPrep.uri}" depends on a variable that may have been mutated by an earlier run(...) call.`
                }
            }

            const resolvedNested = await resolveRunTargetScriptKey(
                nestedRun,
                scriptPrep.uri,
                entryKeySet,
                deps,
                scriptCwd,
                scriptHasCd,
                true
            )
            if (resolvedNested.status === 'unresolved') {
                visiting.delete(scriptKey)
                return { ok: false, reason: resolvedNested.reason }
            }
            const nestedInfo = await collectTransitiveScriptInfo(resolvedNested.scriptKey, visiting)
            if (!nestedInfo.ok) {
                visiting.delete(scriptKey)
                return nestedInfo
            }
            const nestedInsideLoop = isPositionInsideLoop(
                scriptPrep.sourceIndex,
                scriptPrep.codeInfo.globalScopeInfo,
                nestedRun.range.start
            )
            earlierNestedRuns.push({
                afterPos: nestedInsideLoop ? Position.create(0, 0) : nestedRun.range.end,
                injectedVars: nestedInfo.vars
            })
            for (const v of nestedInfo.vars) {
                vars.add(v)
            }
            scripts.push(...nestedInfo.scripts)
        }
        visiting.delete(scriptKey)
        const result: SuccessfulTransitiveScriptInfo = { ok: true, vars, scripts }
        transitiveScriptInfoCache.set(scriptKey, result)
        return result
    }

    let needsActivePaths = false
    let needsMatlabCwd = false
    for (const prep of dispatchFiles.values()) {
        if (!needsActivePaths && (prep.scopedRoot != null || prep.dynamic.stringDispatchCalls.some(c => c.testSelection != null) ||
            prep.setupRoot != null || prep.fixtureRoot != null || prep.visits.length > 0 ||
            prep.dynamic.pathMutations.some(pm => pm.kind === 'addpath' && pm.resolved))) {
            needsActivePaths = true
        }
        if (
            !needsMatlabCwd &&
            prep.dynamic.runCalls.some(rc =>
                rc.resolvedPath != null &&
                !rc.isAbsolutePath &&
                !BARE_SCRIPT_NAME_RE.test(rc.resolvedPath.trim())
            )
        ) {
            needsMatlabCwd = true
        }
    }
    const activePathDirs: readonly string[] | null = needsActivePaths
        ? (
                deps.activePathDirs ??
                (typeof deps.pathSynchronizer.getOrderedActivePaths === 'function'
                    ? await deps.pathSynchronizer.getOrderedActivePaths()
                    : null)
            )
        : null
    let matlabCwd: string | null = null
    if (needsMatlabCwd) {
        if (deps.matlabCwd !== undefined) {
            matlabCwd = deps.matlabCwd
        } else if (typeof deps.pathSynchronizer.getSynchronizedWorkingDirectory === 'function') {
            matlabCwd = await deps.pathSynchronizer.getSynchronizedWorkingDirectory()
        }
    }
    const folderInventoryCache = new Map()

    const buildPrepScopeHelpers = (prep: PreparedFile): {
        readonly scopeCtxByKey: Map<string, ScopedVisitContext> | undefined
        readonly scopeKeyByFnScope: Map<MatlabFunctionScopeInfo, string> | undefined
        readonly propagateUnresolvedTaintToParents: (scopeKey: string) => void
        readonly propagateInjectedVarsToParents: (scopeKey: string, injectedVars: ReadonlySet<string>) => void
    } => {
        const needsScopeLookup = prep.dynamic.evalCalls.length > 0 || prep.dynamic.runCalls.length > 0
        const scopeCtxByKey = needsScopeLookup
            ? new Map<string, ScopedVisitContext>(prep.ownedScopes.map(c => [c.scopeKey, c]))
            : undefined
        const scopeKeyByFnScope = needsScopeLookup
            ? new Map<MatlabFunctionScopeInfo, string>()
            : undefined
        if (scopeKeyByFnScope != null) {
            for (const c of prep.ownedScopes) {
                if (c.scope instanceof MatlabFunctionScopeInfo) {
                    scopeKeyByFnScope.set(c.scope, c.scopeKey)
                }
            }
        }
        const propagateUnresolvedTaintToParents = (scopeKey: string): void => {
            const ctx = scopeCtxByKey?.get(scopeKey)
            if (ctx == null || ctx.parentFunctionScopes.length === 0) {
                return
            }
            for (const parentScope of ctx.parentFunctionScopes) {
                const parentKey = scopeKeyByFnScope?.get(parentScope)
                if (parentKey != null) {
                    addUnresolvedRunOrEvalAfter(`${prep.key}|${parentKey}`, Position.create(0, 0))
                }
            }
        }
        const propagateInjectedVarsToParents = (scopeKey: string, injectedVars: ReadonlySet<string>): void => {
            const ctx = scopeCtxByKey?.get(scopeKey)
            if (ctx == null || ctx.parentFunctionScopes.length === 0) {
                return
            }
            for (const parentScope of ctx.parentFunctionScopes) {
                const parentKey = scopeKeyByFnScope?.get(parentScope)
                if (parentKey == null) {
                    continue
                }
                const parentScopeId = `${prep.key}|${parentKey}`
                const parentPersistents = prep.sourceIndex != null
                    ? parsePersistentDeclarations(prep.sourceIndex, parentScope)
                    : new Set<string>()
                for (const vName of injectedVars) {
                    const isSharedWithParent =
                        parentScope.variables.has(vName) ||
                        parentScope.inputArgs.has(vName) ||
                        parentScope.outputArgs.has(vName) ||
                        parentScope.globals.has(vName) ||
                        parentPersistents.has(vName)
                    if (!isSharedWithParent) {
                        continue
                    }
                    let parentInjections = scriptInjectedVarsAfterRunByScope.get(parentScopeId)
                    if (parentInjections == null) {
                        parentInjections = []
                        scriptInjectedVarsAfterRunByScope.set(parentScopeId, parentInjections)
                    }
                    parentInjections.push({ varName: vName, afterPos: Position.create(0, 0) })
                }
            }
        }
        return { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents, propagateInjectedVarsToParents }
    }

    const callerDynamicTaintedScripts = new Set<string>()
    const hasDirectLoadCall = (scope: MatlabFunctionScopeInfo | MatlabGlobalScopeInfo): boolean =>
        scope.functionOrUnboundReferences.has('load')

    // Pass 1 (Section 5b): run(...) resolution + bidirectional variable injection across ALL files
    // BEFORE Section 5a (`evalCalls`) so `scriptInjectedVarsAfterRunByScope` and
    // `callerInjectedVarsByScriptKey` are fully populated before inspecting any `evalc` site.
    for (const prep of dispatchFiles.values()) {
        if (prep.dynamic.runCalls.length === 0) {
            continue
        }
        const fileUri = prep.uri
        const { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents, propagateInjectedVarsToParents } = buildPrepScopeHelpers(prep)

        const sortedRuns = [...prep.dynamic.runCalls].sort((a, b) =>
            a.range.start.line !== b.range.start.line
                ? a.range.start.line - b.range.start.line
                : a.range.start.character - b.range.start.character
        )
        for (const runCall of sortedRuns) {
            const scopeId = `${prep.key}|${runCall.scopeKey}`
            const runInsideLoop = isPositionInsideLoop(prep.sourceIndex, runCall.scope, runCall.range.start)
            const effectiveAfterPos = runInsideLoop ? Position.create(0, 0) : runCall.range.end

            // Check whether an earlier run(...) in this same scope could have mutated a variable used by this runCall
            const priorRuns = earlierRunStateByScope.get(scopeId) ?? []
            let taintedByEarlierRun = false
            for (const pr of priorRuns) {
                if (isPositionGreaterThan(runCall.range.start, pr.afterPos)) {
                    if (pr.injectedVars === 'all') {
                        taintedByEarlierRun = true
                        break
                    }
                    for (const rv of runCall.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            taintedByEarlierRun = true
                            break
                        }
                    }
                }
            }
            if (taintedByEarlierRun) {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_argument_uncertain',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: `${runCall.expression} depends on a local variable that may have been mutated by an earlier run(...) call.`
                })
                continue
            }

            const startup = prep.sourceIndex != null && binding != null &&
                (deps.requestType === RequestType.References || deps.requestType === RequestType.RenameSymbol) &&
                prep.dynamic.evalCalls.length === 0 && prep.dynamic.cdCalls.length === 0
                ? boundStartup(prep.sourceIndex, fileUri, runCall, process.env.MATLAB_LSP_BATCH_INPUTS, prep.shadowedPathBuiltins)
                : null
            if (startup?.independent === true && !entryKeySet.has(canonicalFileKey(startup.file)) && binding != null &&
                await independentStartup(startup.file, target.kind === 'test_method' ? [binding.name, target.name] : binding.name)) continue
            const resolved = await resolveRunTargetScriptKey(
                startup == null ? runCall : { ...runCall, resolvedPath: startup.file, isAbsolutePath: true, unresolvedReason: undefined },
                fileUri,
                entryKeySet,
                deps,
                matlabCwd,
                prep.dynamic.scopesWithCd.has(runCall.scopeKey)
            )
            if (resolved.status === 'unresolved') {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_target_unresolved',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: resolved.reason
                })
                continue
            }

            // Emit reference to script file if the target itself IS that file
            const targetDefKey = isStaticMethodTarget(target)
                ? target.canonicalClassDefKey
                : target.canonicalDefKey
            if (target.kind !== 'test_method' && resolved.scriptKey === targetDefKey) {
                occurrences.record({
                    location: Location.create(fileUri, runCall.argRange),
                    role: 'run_script',
                    expression: runCall.expression
                })
            }

            const scriptInfoRes = await collectTransitiveScriptInfo(resolved.scriptKey, new Set())
            if (!scriptInfoRes.ok) {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_effects_unverified',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: scriptInfoRes.reason
                })
                continue
            }

            const scriptVars = scriptInfoRes.vars
            addEarlierRunState(scopeId, effectiveAfterPos, scriptVars)
            propagateInjectedVarsToParents(runCall.scopeKey, scriptVars)

            // Record script -> caller injected variables (suppressing false-positive attribution after runCall
            // AND invalidating typed-receiver facts for injected variables)
            const callerCtx = scopeCtxByKey?.get(runCall.scopeKey)
            const callerImports = callerCtx?.importTable.getScopeImports() ?? EMPTY_SCOPE_IMPORT_TABLE.getScopeImports()
            const callerTargetLeadingNames = getTargetLeadingNames(callerImports)

            let scopeInjections = scriptInjectedVarsAfterRunByScope.get(scopeId)
            if (scopeInjections == null) {
                scopeInjections = []
                scriptInjectedVarsAfterRunByScope.set(scopeId, scopeInjections)
            }
            for (const vName of scriptVars) {
                scopeInjections.push({ varName: vName, afterPos: effectiveAfterPos })
                if (callerTargetLeadingNames.has(vName)) {
                    unresolvedCandidates.push({
                        causeCode: 'script_variable_conflict',
                        uri: fileUri,
                        range: runCall.range,
                        expression: runCall.expression,
                        reason: `Resolved ${runCall.expression} injects variable "${vName}" which collides with target "${targetDisplayName}".`
                    })
                }
            }

            // Record caller -> script injected variables using bindings available at the run point
            // (including variables injected by earlier run(...) calls in this or enclosing scopes),
            // and track caller dynamic taint (eval/load/unresolved-run) for Pass 2 evalc dismissal.
            const callerVarsAtRun = new Set<string>(
                collectCallerVariablesAtRunPoint(
                    runCall.scope,
                    runCall.range.start,
                    prep.sourceIndex,
                    callerCtx?.parentFunctionScopes ?? [],
                    runInsideLoop
                )
            )
            let callerDynamicallyTaintedBeforeRun =
                (runCall.scope instanceof MatlabGlobalScopeInfo && callerDynamicTaintedScripts.has(prep.key)) ||
                [runCall.scope, ...(callerCtx?.parentFunctionScopes ?? [])].some(hasDirectLoadCall)
            const callerParentKeys = new Set<string>(
                (callerCtx?.parentFunctionScopes ?? [])
                    .map(ps => scopeKeyByFnScope?.get(ps))
                    .filter((k): k is string => k != null)
            )
            for (const pr of priorRuns) {
                if (!runInsideLoop && !isPositionGreaterThan(runCall.range.start, pr.afterPos)) {
                    continue
                }
                if (pr.injectedVars === 'all') {
                    callerDynamicallyTaintedBeforeRun = true
                } else {
                    for (const v of pr.injectedVars) {
                        callerVarsAtRun.add(v)
                    }
                }
            }
            for (const parentKey of callerParentKeys) {
                for (const pr of earlierRunStateByScope.get(`${prep.key}|${parentKey}`) ?? []) {
                    if (pr.injectedVars === 'all') {
                        callerDynamicallyTaintedBeforeRun = true
                    } else {
                        for (const v of pr.injectedVars) {
                            callerVarsAtRun.add(v)
                        }
                    }
                }
            }
            if (!callerDynamicallyTaintedBeforeRun && prep.dynamic.evalCalls.length > 0) {
                callerDynamicallyTaintedBeforeRun = prep.dynamic.evalCalls.some(ec =>
                    callerParentKeys.has(ec.scopeKey) ||
                    (
                        ec.scopeKey === runCall.scopeKey &&
                        (
                            runInsideLoop ||
                            isPositionGreaterThan(runCall.range.start, ec.range.start) ||
                            isPositionInsideLoop(prep.sourceIndex, ec.scope, ec.range.start)
                        )
                    )
                )
            }
            for (const executedScript of scriptInfoRes.scripts) {
                if (callerDynamicallyTaintedBeforeRun) {
                    callerDynamicTaintedScripts.add(executedScript.key)
                }
                let scriptCallerSet = callerInjectedVarsByScriptKey.get(executedScript.key)
                if (scriptCallerSet == null) {
                    scriptCallerSet = new Set<string>()
                    callerInjectedVarsByScriptKey.set(executedScript.key, scriptCallerSet)
                }
                const scriptImports = executedScript.importTable.getScopeImports()
                const scriptTargetLeadingNames = getTargetLeadingNames(scriptImports)
                for (const cVar of callerVarsAtRun) {
                    scriptCallerSet.add(cVar)
                    if (
                        scriptTargetLeadingNames.has(cVar) &&
                        (scriptImports.isAmbiguous || executedScript.referencedLeadingNames.has(cVar))
                    ) {
                        unresolvedCandidates.push({
                            causeCode: 'caller_variable_conflict',
                            uri: fileUri,
                            range: runCall.range,
                            expression: runCall.expression,
                            reason: `Caller of ${runCall.expression} defines local variable "${cVar}" which collides with target "${targetDisplayName}" inside "${executedScript.uri}".`
                        })
                    }
                }
            }
        }
    }

    // Pass 2 (Sections 5a, 5a2, 5c): evalCalls, cdCalls, and pathMutations across all files
    for (const prep of dispatchFiles.values()) {
        if (!needsDispatchScan(prep)) continue
        const refs = prep.codeInfo.globalScopeInfo.functionOrUnboundReferences
        const hasClear = refs.has('clear') || refs.has('clearvars')

        // String-only dispatch still reports dynamic calls. It needs no scope or mutation analysis.
        const { dynamic } = prep
        if (!hasClear && dynamic.evalCalls.length === 0 && dynamic.cdCalls.length === 0 &&
            dynamic.pathMutations.length === 0 && dynamic.stringDispatchCalls.every(call => call.testSelection == null)) {
            if (target.kind !== 'test_method') {
                for (const call of dynamic.stringDispatchCalls) {
                    buildStringDispatchCandidates(call, prep, target, staticMatchClasses, externalStaticMatchClasses, allCandidates, unresolvedCandidates)
                }
            }
            continue
        }

        const fileUri = prep.uri
        const { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents } = buildPrepScopeHelpers(prep)

        // 5a0. In standalone scripts, `clear`/`clearvars` can dynamically unshadow a previously assigned
        // variable so subsequent bare calls resolve to a workspace target instead of the variable.
        if (hasClear) {
            const globalScope = prep.codeInfo.globalScopeInfo
            const globalCtx = scopeCtxByKey?.get('global')
            const globalLeads = getTargetLeadingNames(
                globalCtx?.importTable.getScopeImports() ?? EMPTY_SCOPE_IMPORT_TABLE.getScopeImports()
            )
            for (const lead of globalLeads) {
                const varInfo = globalScope.variables.get(lead)
                if (varInfo == null) {
                    continue
                }
                const refSite = varInfo.references[0]?.range ?? globalScope.functionOrUnboundReferences.get(lead)?.references[0]?.range
                if (refSite != null) {
                    unresolvedCandidates.push({
                        causeCode: 'dynamic_dispatch',
                        uri: fileUri,
                        range: refSite,
                        expression: lead,
                        reason: `Script "${fileUri}" invokes clear/clearvars and also binds variable "${lead}", which may unshadow "${lead}" to resolve to target "${targetDisplayName}".`
                    })
                }
            }
        }

        // 5a. Preserve variable taint even for calls proven disjoint from this function.
        const sortedEvals = [...prep.dynamic.evalCalls].sort((a, b) =>
            a.range.start.line !== b.range.start.line
                ? a.range.start.line - b.range.start.line
                : a.range.start.character - b.range.start.character
        )
        for (const evalCall of sortedEvals) {
            const evalScopeId = `${prep.key}|${evalCall.scopeKey}`
            const evalInsideLoop = isPositionInsideLoop(prep.sourceIndex, evalCall.scope, evalCall.range.start)
            addUnresolvedRunOrEvalAfter(evalScopeId, evalInsideLoop ? Position.create(0, 0) : evalCall.range.end)
            propagateUnresolvedTaintToParents(evalCall.scopeKey)
            if (binding != null && evalCall.kind === 'evalc' && evalCall.isDirect) {
                const evalScopeCtx = scopeCtxByKey?.get(evalCall.scopeKey)
                const enclosingParentKeys = new Set<string>(
                    (evalScopeCtx?.parentFunctionScopes ?? [])
                        .map(ps => scopeKeyByFnScope?.get(ps))
                        .filter((k): k is string => k != null)
                )
                const isRelatedScope = (otherScopeKey: string): boolean => {
                    if (otherScopeKey === evalCall.scopeKey || enclosingParentKeys.has(otherScopeKey)) {
                        return true
                    }
                    const otherCtx = scopeCtxByKey?.get(otherScopeKey)
                    return evalCall.scope instanceof MatlabFunctionScopeInfo &&
                        otherCtx?.parentFunctionScopes.includes(evalCall.scope) === true
                }
                const scopeHasRun = prep.dynamic.runCalls.some(rc => isRelatedScope(rc.scopeKey))
                const scopeHasLoad = prep.ownedScopes.some(sc => isRelatedScope(sc.scopeKey) && hasDirectLoadCall(sc.scope))
                const scriptCallerTainted = evalCall.scope instanceof MatlabGlobalScopeInfo && callerDynamicTaintedScripts.has(prep.key)
                const hasPriorOrLoopEval = sortedEvals.some(other =>
                    other !== evalCall &&
                    isRelatedScope(other.scopeKey) &&
                    (
                        other.scopeKey !== evalCall.scopeKey ||
                        isPositionGreaterThan(evalCall.range.start, other.range.start) ||
                        isPositionInsideLoop(prep.sourceIndex, other.scope, other.range.start)
                    )
                )
                const evalEnvTainted = scopeHasRun || scopeHasLoad || scriptCallerTainted || hasPriorOrLoopEval
                const enclosingScopes: Array<MatlabFunctionScopeInfo | MatlabGlobalScopeInfo> = [
                    ...(evalScopeCtx?.parentFunctionScopes ?? []),
                    evalCall.scope
                ]
                const evalSourceIndex = prep.sourceIndex
                const rawHandler = evalSourceIndex == null || evalEnvTainted
                    ? null
                    : capturedErrorHandler(evalSourceIndex, evalCall)
                const handler = rawHandler != null && (
                    evalSourceIndex == null ||
                    !enclosingScopes.some(s =>
                        s instanceof MatlabFunctionScopeInfo &&
                        parsePersistentDeclarations(evalSourceIndex, s).has(rawHandler.name)
                    )
                )
                    ? rawHandler
                    : null
                const evalImports = evalScopeCtx?.importTable.getDynamicImportsBefore(evalCall.range.start, evalInsideLoop)
                const guardedEvalMemberName = target.kind === 'test_method'
                    ? target.name
                    : (isStaticMethodTarget(target) ? target.memberName : null)
                const evalGuardNames = new Set<string>()
                // Guard only leaf symbol/class/member names and exact-target import aliases—never ancestor
                // package prefixes such as `aa` in `aa.scenario.compile`, which would falsely block sibling
                // same-package calls like `evalc('aa.generateGroupBatch(...)')` from being resolved and proved
                // disjoint by PathResolver below.
                if (binding.name.length > 0) {
                    evalGuardNames.add(binding.name)
                }
                if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                    evalGuardNames.add(guardedEvalMemberName)
                }
                const targetQualifiedNames = new Set<string>([binding.qualifiedName, targetDisplayName])
                for (const clsDesc of staticMatchClasses) {
                    if (clsDesc.className.length > 0) evalGuardNames.add(clsDesc.className)
                    targetQualifiedNames.add(clsDesc.qualifiedClassName)
                    if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                        targetQualifiedNames.add(`${clsDesc.qualifiedClassName}.${guardedEvalMemberName}`)
                    }
                }
                for (const extDesc of externalStaticMatchClasses) {
                    if (extDesc.className.length > 0) evalGuardNames.add(extDesc.className)
                    targetQualifiedNames.add(extDesc.qualifiedClassName)
                    if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                        targetQualifiedNames.add(`${extDesc.qualifiedClassName}.${guardedEvalMemberName}`)
                    }
                }
                if (evalImports != null) {
                    for (const [alias, exactQualified] of evalImports.exactByAlias.entries()) {
                        if (alias.length > 0 && targetQualifiedNames.has(exactQualified)) {
                            evalGuardNames.add(alias)
                        }
                    }
                }
                const mentionsTargetSensitiveName = Array.from(evalGuardNames).some(name =>
                    new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(evalCall.expression)
                )
                const directCallee = handler == null && !evalEnvTainted
                    ? (mentionsTargetSensitiveName
                            ? null
                            : capturedDirectCall(evalCall.expression, evalGuardNames))
                    : null
                const directLead = directCallee?.split('.')[0]
                const injectedBeforeEval = directLead != null && (
                    scriptInjectedVarsAfterRunByScope.get(evalScopeId)?.some(
                        item => item.varName === directLead && isPositionGreaterThan(evalCall.range.start, item.afterPos)
                    ) === true ||
                    Array.from(enclosingParentKeys).some(parentKey =>
                        scriptInjectedVarsAfterRunByScope.get(`${prep.key}|${parentKey}`)?.some(
                            item => item.varName === directLead
                        ) === true
                    ) ||
                    (evalCall.scope instanceof MatlabGlobalScopeInfo &&
                        callerInjectedVarsByScriptKey.get(prep.key)?.has(directLead) === true)
                )
                const directShadowed = directCallee != null && directLead != null && (
                    injectedBeforeEval ||
                    enclosingScopes.some(s =>
                        s.variables.has(directLead) ||
                        s.globals.has(directLead) ||
                        s.functionScopes.has(directLead) ||
                        (s instanceof MatlabFunctionScopeInfo && (
                            s.inputArgs.has(directLead) ||
                            s.outputArgs.has(directLead) ||
                            (prep.sourceIndex != null && parsePersistentDeclarations(prep.sourceIndex, s).has(directLead))
                        ))
                    ) ||
                    (!directCallee.includes('.') && (
                        prep.codeInfo.globalScopeInfo.functionScopes.has(directCallee) ||
                        prep.codeInfo.associatedClassInfo?.functionScopes.has(directCallee) === true
                    ))
                )
                const candidateCallee = handler?.name ?? (directShadowed ? null : directCallee)
                const candidateLead = candidateCallee != null
                    ? (candidateCallee.includes('.') ? candidateCallee.slice(0, candidateCallee.indexOf('.')) : candidateCallee)
                    : ''
                const evalImportAmbiguous = evalImports != null && (
                    evalImports.hasGlobalAmbiguity === true ||
                    (evalImports.ambiguousAliases?.has(candidateLead) === true) ||
                    (evalImports.hasGlobalAmbiguity === undefined && evalImports.isAmbiguous)
                )
                if (candidateCallee != null && !evalImportAmbiguous) {
                    const dotIdx = candidateCallee.indexOf('.')
                    const lead = dotIdx >= 0 ? candidateCallee.slice(0, dotIdx) : candidateCallee
                    const tail = dotIdx >= 0 ? candidateCallee.slice(dotIdx) : ''
                    const exactImported = evalImports?.exactByAlias.get(lead)
                    let result: Awaited<ReturnType<typeof resolveExpressionFileOnly>> | null = null
                    let resolvedExpr: string = candidateCallee
                    if (exactImported != null) {
                        const expr = `${exactImported}${tail}`
                        const res = await resolveExpressionFileOnly(expr, fileUri, evalCall.scopeKey, deps.pathResolver)
                        if (res.status === 'error') {
                            throw new ResponseError(
                                ErrorCodes.InternalError,
                                `PathResolver failed while verifying "${expr}" from "${fileUri}": ${res.message}`
                            )
                        }
                        if (res.status === 'resolved') {
                            result = res
                            resolvedExpr = expr
                        }
                    } else {
                        // Resolve ALL active wildcard prefixes to detect multi-wildcard ambiguity
                        const wildcardMatches = new Map<string, { res: Extract<Awaited<ReturnType<typeof resolveExpressionFileOnly>>, { status: 'resolved' }>, expr: string }>()
                        for (const prefix of evalImports?.wildcardPrefixes ?? []) {
                            const expr = `${prefix}.${candidateCallee}`
                            const res = await resolveExpressionFileOnly(expr, fileUri, evalCall.scopeKey, deps.pathResolver)
                            if (res.status === 'error') {
                                throw new ResponseError(
                                    ErrorCodes.InternalError,
                                    `PathResolver failed while verifying "${expr}" from "${fileUri}": ${res.message}`
                                )
                            }
                            if (res.status === 'resolved') {
                                wildcardMatches.set(res.canonicalKey, { res, expr })
                            }
                        }
                        if (wildcardMatches.size === 1) {
                            const only = Array.from(wildcardMatches.values())[0]
                            if (only != null) {
                                result = only.res
                                resolvedExpr = only.expr
                            }
                        } else if (wildcardMatches.size === 0) {
                            const res = await resolveExpressionFileOnly(candidateCallee, fileUri, evalCall.scopeKey, deps.pathResolver)
                            if (res.status === 'error') {
                                throw new ResponseError(
                                    ErrorCodes.InternalError,
                                    `PathResolver failed while verifying "${candidateCallee}" from "${fileUri}": ${res.message}`
                                )
                            }
                            if (res.status === 'resolved') {
                                result = res
                                resolvedExpr = candidateCallee
                            }
                        }
                        // wildcardMatches.size > 1 -> ambiguous multi-wildcard import; leave result = null
                    }
                    // The callback invocation shares its only editable site with the handle definition.
                    // Keep the invocation unresolved until the usual scan proves that exact binding.
                    if (handler != null && target.kind === 'public_function' && handler.name === target.name &&
                        result?.status === 'resolved' && result.canonicalKey === target.canonicalDefKey) {
                        const key = referenceLocationKey(Location.create(fileUri, handler.range))
                        const group = capturedInvocations.get(key) ?? []
                        group.push({
                            causeCode: 'dynamic_dispatch',
                            uri: fileUri,
                            range: evalCall.range,
                            expression: evalCall.expression,
                            reason: 'The captured callback has no confirmed reference at its definition.'
                        })
                        capturedInvocations.set(key, group)
                        continue
                    }
                    const matchesGuardedMemberName = guardedEvalMemberName != null &&
                        candidateCallee.toLowerCase() === guardedEvalMemberName.toLowerCase()
                    if (!matchesGuardedMemberName && result?.status === 'resolved' && result.canonicalKey !== binding.canonicalDefKey) {
                        const fn = preparedByKey.get(result.canonicalKey)?.codeInfo.globalScopeInfo.functionScopes.get(resolvedExpr.split('.').pop() ?? resolvedExpr)
                        if (fn?.isPublic === true && !fn.isMethod) continue
                    }
                }
            }
            unresolvedCandidates.push({
                causeCode: 'dynamic_dispatch',
                uri: fileUri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} cannot be statically verified as complete.`
            })
        }

        // 5a2. A restored visit cannot change this binding when it has no
        // competing name and the original provider remains on the path.
        const verifiedCd = new Set<typeof prep.dynamic.cdCalls[number]>()
        if ((prep.visits.length > 0 || prep.fixtureRoot != null) && binding != null) {
            const parts = binding.qualifiedName.split('.')
            const relative = path.join(...parts.slice(0, -1).map(name => '+' + name), binding.name + '.m')
            const available = target.kind === 'test_method' ||
                isInPrivateFolder(binding.defUri) ||
                activePathDirs?.some(dir => canonicalFileKey(path.join(dir, relative)) === binding.canonicalDefKey) === true
            const extraSensitiveNamesLower = new Set<string>()
            if (target.kind === 'test_method') {
                extraSensitiveNamesLower.add(target.name.toLowerCase())
            } else if (isStaticMethodTarget(target)) {
                extraSensitiveNamesLower.add(target.memberName.toLowerCase())
                for (const clsDesc of staticMatchClasses) {
                    for (const seg of clsDesc.qualifiedClassName.split('.')) {
                        extraSensitiveNamesLower.add(seg.toLowerCase())
                    }
                }
            }
            if (available && prep.fixtureRoot != null) {
                const inventory = await collectFolderSymbolInventory(prep.fixtureRoot, folderInventoryCache)
                if (inventory != null) {
                    const partsClean = target.kind === 'test_method' || isStaticMethodTarget(target)
                        ? parts.every(part => !inventory.packageNames.has(part.toLowerCase()) && !inventory.nonPackageSymbols.has(part.toLowerCase()))
                        : (!inventory.packageNames.has(parts[0].toLowerCase()) && !inventory.nonPackageSymbols.has(parts[0].toLowerCase()))
                    const extrasClean = Array.from(extraSensitiveNamesLower).every(
                        name => !inventory.nonPackageSymbols.has(name) && !inventory.packageNames.has(name)
                    )
                    if (partsClean && extrasClean) {
                        for (const call of prep.dynamic.cdCalls) verifiedCd.add(call)
                    }
                }
            }
            for (const visit of prep.visits) {
                if (!available) break
                const anchor = await resolveExpressionFileOnly(visit.anchor, fileUri, visit.enter.scopeKey, deps.pathResolver)
                if (anchor.status !== 'resolved' || !entryKeySet.has(anchor.canonicalKey)) continue
                const dir = path.join(path.dirname(anchor.fsPath), 'private')
                const inventory = await collectFolderSymbolInventory(dir, folderInventoryCache)
                if (inventory == null || parts.some(part => inventory.nonPackageSymbols.has(part.toLowerCase()) ||
                    inventory.packageNames.has(part.toLowerCase())) ||
                    Array.from(extraSensitiveNamesLower).some(
                        name => inventory.nonPackageSymbols.has(name) || inventory.packageNames.has(name)
                    )) continue
                verifiedCd.add(visit.enter)
                verifiedCd.add(visit.restore)
            }
        }
        for (const cdCall of prep.dynamic.cdCalls) {
            if (verifiedCd.has(cdCall)) continue
            unresolvedCandidates.push({
                causeCode: 'unverified_reference',
                uri: fileUri,
                range: cdCall.range,
                expression: cdCall.expression,
                reason: `Working-directory mutation via ${cdCall.expression} can change MATLAB symbol resolution and cannot be statically verified as complete.`
            })
        }

        // 5c. Path mutations (`rmpath`, mutating `path(...)`, `addpath`)
        // Check the temporary directory against the queried package, including
        // shadows of the builtins used to save and restore the search path.
        const safeFolder = async (folder: string): Promise<boolean> => {
            if (activePathDirs == null) return false
            if (target.kind === 'test_method') {
                const parts = target.qualifiedClassName.split('.')
                const inventory = await collectFolderSymbolInventory(folder, folderInventoryCache)
                return inventory != null && [...parts.map(p => p.toLowerCase()), target.name.toLowerCase(), 'path', 'oncleanup', 'addpath', 'runtests'].every(name =>
                    !inventory.packageNames.has(name) && !inventory.nonPackageSymbols.has(name))
            }
            if (target.kind !== 'public_function' || target.packageName.length === 0) return false
            const parts = target.qualifiedName.split('.')
            const relative = path.join(...parts.slice(0, -1).map(p => '+' + p), target.name + '.m')
            if (!activePathDirs.some(dir => canonicalFileKey(path.join(dir, relative)) === target.canonicalDefKey)) return false
            const inventory = await collectFolderSymbolInventory(folder, folderInventoryCache)
            return inventory != null && [parts[0].toLowerCase(), 'path', 'oncleanup', 'addpath', 'runtests'].every(name =>
                !inventory.packageNames.has(name) && !inventory.nonPackageSymbols.has(name))
        }
        const scopedAddition = prep.scopedRoot != null && await safeFolder(prep.scopedRoot)
        const testRootVerified = prep.setupRoot != null && target.kind === 'public_function' &&
            target.packageName.length > 0 && activePathDirs != null &&
            await verifyTestPackageRoot(prep.setupRoot, target, entryKeySet, activePathDirs)
        for (const pm of prep.dynamic.pathMutations) {
            if (testRootVerified || prep.restoresPath || scopedAddition) continue
            if (pm.kind !== 'addpath') {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: pm.reason
                })
                continue
            }
            if (!pm.resolved) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: pm.reason
                })
                continue
            }
            // Verify none of addpath's referenced local variables were tainted by an earlier run(...) in this scope
            const scopeId = `${prep.key}|${pm.scopeKey}`
            const priorRuns = earlierRunStateByScope.get(scopeId) ?? []
            let tainted = false
            for (const pr of priorRuns) {
                if (isPositionGreaterThan(pm.range.start, pr.afterPos)) {
                    if (pr.injectedVars === 'all') {
                        tainted = true
                        break
                    }
                    for (const rv of pm.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            tainted = true
                            break
                        }
                    }
                }
            }
            if (tainted) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: `${pm.expression} depends on a variable that may have been mutated by an earlier run(...) call.`
                })
                continue
            }

            const verification = await verifyAddpathMutation(pm.dirs, pm.mode, activePathDirs, folderInventoryCache)
            if (!verification.safe) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: verification.reason ?? `addpath call "${pm.expression}" could alter MATLAB search path resolution.`
                })
            }
        }

        // 5d. feval / str2func / runtests (test_method handles stringDispatchCalls in Phase 3)
        if (target.kind !== 'test_method') {
            for (const call of prep.dynamic.stringDispatchCalls) {
                const tests = call.testSelection
                if (tests != null && prep.dynamic.runCalls.length === 0 && prep.dynamic.evalCalls.length === 0 &&
                    await safeFolder(tests.path.endsWith('.m') ? path.dirname(tests.path) : tests.path) &&
                    await indexedTestSelection(tests, preparedByKey)) continue
                buildStringDispatchCandidates(
                    call,
                    prep,
                    target,
                    staticMatchClasses,
                    externalStaticMatchClasses,
                    allCandidates,
                    unresolvedCandidates
                )
            }
        }
    }

    const runSuppression: RunBindingSuppressionContext = {
        scriptInjectedVarsAfterRunByScope,
        callerInjectedVarsByScriptKey,
        unresolvedRunOrEvalAfterByScope
    }

    if (target.kind === 'test_method') {
        await scanTestMethodFiles(
            target,
            preparedByKey,
            deps.pathResolver,
            runSuppression,
            occurrences,
            unresolvedCandidates,
            extraFailedFiles
        )
        return { occurrences, unresolvedCandidates, extraFailedFiles }
    }

    // Phase 3: Run Passes 1, 2, 3, 4 & variable-receiver checks across all prepared files
    const receiverResolutionDeps: ClassNameResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        trackedView: deps.trackedView,
        pathResolver: deps.pathResolver,
        documentManager: deps.documentManager,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch: deps.pathSynchronizer.getPathEpoch(),
        isUriInWorkspace: (targetUri: string): boolean => preparedByKey.has(canonicalFileKey(targetUri)),
        requireSingleParamForSelfReceiver: true
    }
    const candidateFiles = target.kind === 'public_function' && deps.referenceFileCache != null &&
        deps.referenceWorkspace?.files === preparedByKey
        ? deps.referenceWorkspace.candidates(target.name)
        : preparedByKey.values()
    for (const prep of candidateFiles) {
        // Public function identifiers and exact imports spell the terminal name.
        // Ambiguous imports can affect any target, even without that spelling.
        if (target.kind === 'public_function' && !prep.hasAmbiguousImports &&
            prep.text != null && !prep.text.includes(target.name)) continue

        const { candidates, unresolved } = await collectCandidatesForFile(
            prep,
            target,
            runSuppression,
            staticMatchClasses,
            externalStaticMatchClasses,
            staticInheritance,
            receiverResolutionDeps
        )
        allCandidates.push(...candidates)
        unresolvedCandidates.push(...unresolved)
    }

    const recordMatchedCandidate = (candidate: CandidateToVerify): void => {
        const location = Location.create(candidate.uri, candidate.range)
        const role = candidate.matchSource ?? 'identifier'
        if (capturedInvocations.size > 0 && role === 'identifier' && candidate.ambiguousReason == null) {
            capturedInvocations.delete(referenceLocationKey(location))
        }
        occurrences.record(
            role === 'string_dispatch' || role === 'run_script'
                ? { location, role, expression: candidate.rawExpression }
                : { location, role }
        )
    }

    // Candidates already contain the expressions selected in each scope. Use the
    // same file-level MATLAB path lookup as definition resolution for each expression.
    const requests: Array<{ identifier: string, contextFileUri: string }> = []
    const groups: Array<{ start: number, offset: number }> = []
    for (let i = 0; i < allCandidates.length; i++) {
        const candidate = allCandidates[i]
        if (i > 0 && sameLookup(allCandidates[i - 1], candidate)) continue
        // Save the batch position before resolution can stop at an earlier expression.
        groups.push({ start: i, offset: requests.length })
        if (candidate.directSameFileMatch) continue
        for (const expression of candidate.resolveExpressions) {
            requests.push({ identifier: expression, contextFileUri: candidate.uri })
        }
    }
    const batch = await deps.pathResolver.resolvePathsBatch?.(requests, width => {
        // Limit speculative path checks to indexed siblings named in the same caller scope.
        const { identifier, contextFileUri } = requests[0]
        if (target.kind !== 'public_function' || target.qualifiedName !== identifier) return []
        const caller = tryGetNormalizedFsPath(contextFileUri)
        if (caller == null) return []
        const candidate = allCandidates.find(item => !item.directSameFileMatch && item.resolveExpressions.length > 0)
        const file = preparedByKey.get(canonicalFileKey(caller))
        const context = file?.ownedScopes.find(ctx => ctx.scopeKey === candidate?.scopeKey)
        if (context == null) return []
        const names = [...context.scope.functionOrUnboundReferences.keys()]
        const index = names.indexOf(identifier)
        if (index < 0) return []
        // Spread the checks across groups so a short final group reduces the work on earlier misses.
        const groupCount = Math.ceil(names.length / width)
        const size = Math.ceil(names.length / groupCount)
        const first = Math.floor(index / size) * size
        const folder = path.dirname(caller)
        return names.slice(first, first + size).filter(name =>
            preparedByKey.has(canonicalFileKey(path.join(folder, name + '.m')))
        )
    }, (name, key) => {
        // Recheck the declaration after path synchronization, in the same turn as the lookup.
        if (!ReadLeases.synchronizedReferences || target.kind !== 'public_function' || target.name !== name || target.qualifiedName !== name ||
            target.canonicalDefKey !== key) return false
        const entry = deps.fileInfoIndex.getEntryByCanonicalKey(key)
        const code = entry?.codeInfo
        return entry?.status === 'ok' && entry.lifecycleState === 'closed' && code != null &&
            code.package === '' && code.classDefFolder == null && code.associatedClassInfo == null &&
            code.globalScopeInfo.classScope == null && code.globalScopeInfo.functionScopes.keys().next().value === name
    })

    // Resolve each call in its own scope, but inspect each resulting path once per scan.
    const privateTargets = new Map<string, string | null>()
    const directories = new Map<string, boolean>()
    const checkDirectory = async (fsPath: string): Promise<boolean> => {
        const known = directories.get(fsPath)
        if (known != null) return known
        const result = await isDirectoryPath(fsPath)
        directories.set(fsPath, result)
        return result
    }
    for (let i = 0; i < groups.length; i++) {
        const { start, offset } = groups[i]
        const end = groups[i + 1]?.start ?? allCandidates.length
        const resolution = await resolveCandidate(allCandidates[start], target, deps, checkDirectory, privateTargets, batch, offset)
        if (resolution === 'other') continue

        for (let j = start; j < end; j++) {
            const candidate = allCandidates[j]
            if (resolution === 'match') {
                if (candidate.ambiguousReason == null || candidate.includeMatchWhenAmbiguous) {
                    recordMatchedCandidate(candidate)
                }
                if (candidate.ambiguousReason == null) continue
            }
            unresolvedCandidates.push({
                causeCode: candidate.ambiguousReason != null ? 'ambiguous_reference' : 'unverified_reference',
                uri: candidate.uri,
                range: candidate.range,
                expression: candidate.rawExpression,
                reason: candidate.ambiguousReason ??
                    `Candidate "${candidate.rawExpression}" could not be resolved on the MATLAB path.`
            })
        }
    }

    for (const pending of capturedInvocations.values()) unresolvedCandidates.push(...pending)
    return { occurrences, unresolvedCandidates, extraFailedFiles }
}
