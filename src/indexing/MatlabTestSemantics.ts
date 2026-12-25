// Copyright 2026 The MathWorks, Inc.

import { Position, SymbolKind } from 'vscode-languageserver'
import {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from './FileInfoIndex'
import {
    ClassHierarchyIndex,
    ExternalClassNode,
    getWorkspaceMethodAttributes,
    UnresolvedSuperclassInfo,
    WorkspaceClassNode
} from './ClassHierarchyIndex'
import { analyzeFileDynamicDispatch } from './DynamicDispatchAnalyzer'
import { collectOwnedScopes, SourceIndex } from './MatlabSourceRecovery'
import { parseMatlabPathContext } from './MatlabSymbolTree'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'

/**
 * External MATLAB unit-test base classes whose subclasses are dynamically discovered
 * and invoked by `runtests` / test runners without static call sites.
 */
export const MATLAB_TEST_BASE_CLASSES: readonly string[] = [
    'matlab.unittest.TestCase',
    'matlab.perftest.TestCase',
    'matlab.uitest.TestCase'
]

/**
 * Function-based test hook names automatically discovered by `functiontests(localfunctions)`.
 */
export const MATLAB_FUNCTION_TEST_HOOK_NAMES: ReadonlySet<string> = new Set([
    'setup',
    'teardown',
    'setupOnce',
    'teardownOnce'
])

/**
 * Case-insensitive function-based test hook names matched during test-impact selection.
 */
export const MATLAB_FUNCTION_TEST_HOOK_NAMES_LOWER: ReadonlySet<string> = new Set([
    'setup',
    'teardown',
    'setuponce',
    'teardownonce'
])

export const MATLAB_FUNCTION_TEST_NAME_RE = /^(?:test[A-Za-z0-9_]*|[A-Za-z0-9_]*Test)$/i

const PROPERTY_ACCESSOR_PREFIX_RE = /^(?:get|set)\.([A-Za-z][A-Za-z0-9_]*)$/

export type FunctionBasedTestDetection = 'confirmed' | 'unresolved' | 'no'

export interface FunctionBasedTestFacts {
    readonly isFunctionFile: boolean
    readonly hasFunctionTestsPrimitive: boolean
    readonly hasLocalFunctionsPrimitive: boolean
    readonly hasPrimaryFunctionTestsPrimitive: boolean
    readonly hasUnresolvedDispatch: boolean
    readonly isConfirmedSuite: boolean
    readonly guardDetection: FunctionBasedTestDetection
}

export interface AncestorUnknownEdge {
    readonly uri?: string
    readonly reason: string
}

export interface AncestorWalkResult {
    readonly workspaceAncestors: readonly WorkspaceClassNode[]
    readonly externalAncestors: readonly ExternalClassNode[]
    readonly ancestorKeys: ReadonlySet<string>
    readonly hasCycle: boolean
    readonly hasUnknownEdge: boolean
    readonly unknownReason?: string
    readonly unknownEdges: readonly AncestorUnknownEdge[]
}

export interface TestClassHierarchyFacts {
    readonly classNode: WorkspaceClassNode
    readonly frameworkBaseClass: string | null
    readonly isAbstract: boolean | 'unknown'
    readonly isEffectivelySealed: boolean | 'unknown'
    readonly ancestors: AncestorWalkResult
    readonly unresolvedAncestors: readonly UnresolvedSuperclassInfo[]
}

export type TestClassificationGapCode =
    | 'unknown_class_attribute'
    | 'unknown_member_attribute'
    | 'unresolved_superclass'
    | 'hierarchy_cycle'
    | 'unknown_hierarchy_legality'
    | 'unresolved_function_test_dispatch'

export interface TestClassificationGap {
    readonly code: TestClassificationGapCode
    readonly reason: string
    readonly uri?: string
}

export type MatlabTestSelectionKind =
    | 'unittest_method'
    | 'unittest_class'
    | 'function_test'
    | 'test_file'

export interface TestDeclarationClassification {
    readonly match: {
        readonly kind: MatlabTestSelectionKind
        readonly runnable: boolean
        readonly suiteUri: string
        readonly suiteClassNode?: WorkspaceClassNode
        readonly procedure?: string
    } | null
    readonly gaps: readonly TestClassificationGap[]
}

export type MatlabFileKind = 'classdef' | 'function' | 'script' | 'empty'

/**
 * Checks whether a MATLAB file follows the named test-script convention (`Test*`, `test_*`,
 * `*Test`, `*Tests`, `*_test`).
 */
export function isTestNamedScript (uriOrPath: string): boolean {
    const stem = parseMatlabPathContext(uriOrPath).fileStem
    if (stem.length === 0) {
        return false
    }
    return (
        stem.startsWith('Test') ||
        stem.startsWith('test_') ||
        stem.endsWith('Test') ||
        stem.endsWith('Tests') ||
        stem.endsWith('_test') ||
        stem.toLowerCase().endsWith('tests')
    )
}

/**
 * Determines whether a committed MATLAB file is a classdef, function file, executable script,
 * or empty/comment-only file without conflating empty files with executable scripts.
 */
export function classifyMatlabFileKind (
    entry: Readonly<FileIndexEntry>,
    sourceIndex: SourceIndex | null
): MatlabFileKind {
    const codeInfo = entry.codeInfo
    if (entry.status !== 'ok' || codeInfo == null) {
        return 'empty'
    }
    if (codeInfo.globalScopeInfo.classScope != null) {
        return 'classdef'
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic) {
            return 'function'
        }
    }
    if (sourceIndex == null) {
        return 'empty'
    }

    // Determine where top-level script statements end (before the first local function, if any).
    let topLevelEndOffset = sourceIndex.text.length
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        const scope = fn.functionScopeInfo
        if (scope != null) {
            const startOffset = sourceIndex.positionToOffset(scope.range.start)
            if (startOffset < topLevelEndOffset) {
                topLevelEndOffset = startOffset
            }
        }
    }

    const prefix = sourceIndex.text.slice(0, topLevelEndOffset)
    return hasExecutableMatlabCode(prefix) ? 'script' : 'empty'
}

function hasExecutableMatlabCode (text: string): boolean {
    const lines = text.split('\n')
    let blockCommentDepth = 0
    for (const rawLine of lines) {
        const trimmed = rawLine.trim()
        if (trimmed === '%{') {
            blockCommentDepth += 1
            continue
        }
        if (blockCommentDepth > 0) {
            if (trimmed === '%}') {
                blockCommentDepth -= 1
            }
            continue
        }
        if (trimmed.length === 0 || trimmed.startsWith('%')) {
            continue
        }
        // Ignore standalone continuation ellipses with trailing comments.
        if (trimmed.startsWith('...')) {
            continue
        }
        return true
    }
    return false
}

function hasPrimaryPublicFunction (codeInfo: MatlabCodeInfo): boolean {
    if (codeInfo.globalScopeInfo.classScope != null) {
        return false
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic) {
            return true
        }
    }
    return false
}

/**
 * Inspects function-based unit-test evidence for a MATLAB file, keeping conservative
 * mutation-guard detection (`guardDetection`) separate from positive suite-construction
 * evidence (`isConfirmedSuite`) required for test selection.
 */
export function inspectFunctionBasedTestFacts (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): FunctionBasedTestFacts {
    const isFunctionFile = hasPrimaryPublicFunction(codeInfo)
    let rawFunctionTests = false
    let rawLocalFunctions = false
    let rawPrimaryFunctionTests = false

    const visitScope = (scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): void => {
        if (scope.functionOrUnboundReferences.has('functiontests')) {
            rawFunctionTests = true
            if (
                scope instanceof MatlabFunctionScopeInfo &&
                scope.parentScope === codeInfo.globalScopeInfo &&
                scope.functionInfo.isPublic
            ) {
                rawPrimaryFunctionTests = true
            }
        }
        if (scope.functionOrUnboundReferences.has('localfunctions')) {
            rawLocalFunctions = true
        }
        for (const fn of scope.functionScopes.values()) {
            if (fn.functionScopeInfo != null) {
                visitScope(fn.functionScopeInfo)
            }
        }
    }

    visitScope(codeInfo.globalScopeInfo)
    const classScope = codeInfo.globalScopeInfo.classScope
    if (classScope != null) {
        for (const method of classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null) {
                visitScope(method.functionScopeInfo)
            }
        }
    }

    let dynamicFunctionTests = false
    let dynamicLocalFunctions = false
    let dynamicPrimaryFunctionTests = false
    let hasUnresolvedDispatch = false

    if (sourceIndex != null) {
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)
        const fileFsPath = tryGetNormalizedFsPath(codeInfo.uri) ?? ''
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)
        dynamicFunctionTests = dynamic.hasFunctionTestsPrimitive
        dynamicLocalFunctions = dynamic.hasLocalFunctionsPrimitive
        dynamicPrimaryFunctionTests = dynamic.hasPrimaryFunctionTestsPrimitive
        hasUnresolvedDispatch = dynamic.hasUnresolvedFunctionTestDispatch
    }

    // Conservative mutation guards keep raw unbound references as well as dynamic literals.
    const guardConfirmed =
        rawFunctionTests ||
        rawLocalFunctions ||
        dynamicFunctionTests ||
        dynamicLocalFunctions
    const guardDetection: FunctionBasedTestDetection = guardConfirmed
        ? 'confirmed'
        : (hasUnresolvedDispatch ? 'unresolved' : 'no')

    // When SourceIndex is available, rely on unshadowed DynamicDispatchAnalyzer facts for test selection.
    const hasFunctionTestsPrimitive = sourceIndex != null ? dynamicFunctionTests : rawFunctionTests
    const hasLocalFunctionsPrimitive = sourceIndex != null ? dynamicLocalFunctions : rawLocalFunctions
    const hasPrimaryFunctionTestsPrimitive = sourceIndex != null ? dynamicPrimaryFunctionTests : rawPrimaryFunctionTests
    // MATLAB runtests invokes the file's primary function; require primary-function functiontests(...) evidence.
    const isConfirmedSuite = isFunctionFile && hasPrimaryFunctionTestsPrimitive

    return {
        isFunctionFile,
        hasFunctionTestsPrimitive,
        hasLocalFunctionsPrimitive,
        hasPrimaryFunctionTestsPrimitive,
        hasUnresolvedDispatch,
        isConfirmedSuite,
        guardDetection
    }
}

/**
 * Classifies whether a MATLAB `.m` file participates in function-based unit tests for
 * conservative mutation guards (`'confirmed' | 'unresolved' | 'no'`).
 */
export function inspectFunctionBasedTestFile (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): FunctionBasedTestDetection {
    return inspectFunctionBasedTestFacts(codeInfo, sourceIndex).guardDetection
}

/**
 * Walks all transitive superclasses (both workspace and external MVM intermediaries)
 * upward from `classKey`, detecting upward cycles and unknown inheritance edges.
 */
export function collectTransitiveAncestors (
    hierarchy: ClassHierarchyIndex,
    classKey: string
): AncestorWalkResult {
    const workspaceAncestors: WorkspaceClassNode[] = []
    const externalAncestors: ExternalClassNode[] = []
    const ancestorKeys = new Set<string>()
    const activeStack = new Set<string>([classKey])
    const visited = new Set<string>([classKey])
    let hasCycle = false
    let hasUnknownEdge = false
    let unknownReason: string | undefined
    const unknownEdges: AncestorUnknownEdge[] = []
    const seenUnknownEdgeKeys = new Set<string>()

    const dfs = (curKey: string): void => {
        const curNode = hierarchy.getNode(curKey)
        const edges = hierarchy.getDirectParentEdges(curKey)
        for (const edge of edges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            const parentNode = hierarchy.getNode(edge.parentKey)
            if (edge.legality === 'unknown') {
                hasUnknownEdge = true
                if (unknownReason == null) {
                    unknownReason = edge.reason ?? `Undetermined inheritance legality for "${edge.rawBaseName}".`
                }
                let scopedEdge: AncestorUnknownEdge
                if (parentNode?.kind === 'workspace') {
                    scopedEdge = {
                        uri: parentNode.defUri,
                        reason: `Class "${parentNode.qualifiedName}" has undetermined Sealed/AllowedSubclasses attributes.`
                    }
                } else if (curNode?.kind === 'workspace') {
                    scopedEdge = {
                        uri: curNode.defUri,
                        reason: `Inheritance legality for "${curNode.qualifiedName}" could not be determined.`
                    }
                } else {
                    scopedEdge = {
                        reason: 'Inheritance legality for an external ancestor could not be determined.'
                    }
                }
                const edgeKey = `${scopedEdge.uri ?? ''}|${scopedEdge.reason}`
                if (!seenUnknownEdgeKeys.has(edgeKey)) {
                    seenUnknownEdgeKeys.add(edgeKey)
                    unknownEdges.push(scopedEdge)
                }
            }
            if (activeStack.has(edge.parentKey)) {
                hasCycle = true
                continue
            }
            if (parentNode == null) {
                continue
            }
            if (!ancestorKeys.has(edge.parentKey)) {
                ancestorKeys.add(edge.parentKey)
                if (parentNode.kind === 'workspace') {
                    workspaceAncestors.push(parentNode)
                } else {
                    externalAncestors.push(parentNode)
                }
            }
            if (visited.has(edge.parentKey)) {
                continue
            }
            visited.add(edge.parentKey)
            activeStack.add(edge.parentKey)
            dfs(edge.parentKey)
            activeStack.delete(edge.parentKey)
        }
    }

    dfs(classKey)

    return {
        workspaceAncestors,
        externalAncestors,
        ancestorKeys,
        hasCycle,
        hasUnknownEdge,
        unknownReason,
        unknownEdges
    }
}

/**
 * Returns structured unresolved-superclass records lying on `classKey` or any of its
 * reachable workspace/external ancestors.
 */
export function collectUnresolvedSuperclassesOnAncestors (
    hierarchy: ClassHierarchyIndex,
    classKey: string,
    ancestorKeys: ReadonlySet<string>
): UnresolvedSuperclassInfo[] {
    const allUnresolved = hierarchy.getUnresolvedSuperclasses()
    const matching: UnresolvedSuperclassInfo[] = []
    const relevantUris = new Set<string>()
    const relevantExternalNames = new Set<string>()
    const rootNode = hierarchy.getWorkspaceClass(classKey)
    if (rootNode != null) {
        relevantUris.add(canonicalFileKey(rootNode.defUri))
    }
    for (const ancKey of ancestorKeys) {
        const ancNode = hierarchy.getNode(ancKey)
        if (ancNode?.kind === 'workspace') {
            relevantUris.add(canonicalFileKey(ancNode.defUri))
        } else if (ancNode?.kind === 'external') {
            relevantExternalNames.add(ancNode.qualifiedName)
        }
    }
    for (const item of allUnresolved) {
        if (relevantUris.has(canonicalFileKey(item.subclassUri)) || relevantExternalNames.has(item.subclassName)) {
            matching.push(item)
        }
    }
    return matching
}

export function getUnresolvedSuperclassesOnAncestors (
    hierarchy: ClassHierarchyIndex,
    classKey: string,
    ancestorKeys: ReadonlySet<string>
): string[] {
    return collectUnresolvedSuperclassesOnAncestors(hierarchy, classKey, ancestorKeys).map(
        item => `${item.subclassName} < ${item.superclassName} (${item.reason})`
    )
}

/**
 * Returns the first MATLAB test-framework base class transitively inherited by `classKey`,
 * or `null` if none is established.
 */
export function findFrameworkTestBaseClass (
    hierarchy: ClassHierarchyIndex,
    classKey: string
): string | null {
    for (const testBase of MATLAB_TEST_BASE_CLASSES) {
        if (hierarchy.hasTransitiveAncestorByName(classKey, testBase)) {
            return testBase
        }
    }
    return null
}

/**
 * Inspects a workspace class's test-framework ancestry, abstractness/sealing attributes,
 * and upward hierarchy completeness facts.
 */
export function inspectTestClassHierarchy (
    hierarchy: ClassHierarchyIndex,
    classKey: string
): TestClassHierarchyFacts | null {
    const classNode = hierarchy.getWorkspaceClass(classKey)
    if (classNode == null) {
        return null
    }
    const ancestors = collectTransitiveAncestors(hierarchy, classKey)
    const unresolvedAncestors = collectUnresolvedSuperclassesOnAncestors(hierarchy, classKey, ancestors.ancestorKeys)
    const frameworkBaseClass = findFrameworkTestBaseClass(hierarchy, classKey)
    return {
        classNode,
        frameworkBaseClass,
        isAbstract: classNode.attributes.isAbstract,
        isEffectivelySealed: classNode.attributes.isEffectivelySealed,
        ancestors,
        unresolvedAncestors
    }
}

function findEnclosingFunctionScopeByDeclPosition (
    codeInfo: MatlabCodeInfo,
    position: Position
): MatlabFunctionScopeInfo | null {
    const searchScope = (fnScope: MatlabFunctionScopeInfo): MatlabFunctionScopeInfo | null => {
        if (isPositionWithinRange(position, fnScope.declarationNameId.range)) {
            return fnScope
        }
        for (const nested of fnScope.functionScopes.values()) {
            if (nested.functionScopeInfo != null) {
                const found = searchScope(nested.functionScopeInfo)
                if (found != null) {
                    return found
                }
            }
        }
        return null
    }

    const classScope = codeInfo.globalScopeInfo.classScope
    if (classScope != null) {
        for (const method of classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null && method.functionScopeInfo.parentScope === classScope.classdefInfo) {
                const found = searchScope(method.functionScopeInfo)
                if (found != null) {
                    return found
                }
            }
        }
    }

    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            const found = searchScope(fn.functionScopeInfo)
            if (found != null) {
                return found
            }
        }
    }

    return null
}

function findEnclosingClassMethod (
    codeInfo: MatlabCodeInfo,
    fnScope: MatlabFunctionScopeInfo
): { readonly methodInfo: MatlabFunctionInfo, readonly methodName: string } | null {
    let cur: MatlabFunctionScopeInfo = fnScope
    while (cur.parentScope instanceof MatlabFunctionScopeInfo) {
        cur = cur.parentScope
    }
    if (cur.parentScope instanceof MatlabClassdefInfo) {
        return {
            methodInfo: cur.functionInfo,
            methodName: cur.declarationNameId.name
        }
    }
    if (cur.functionInfo.isMethod && codeInfo.associatedClassInfo != null) {
        const name = cur.declarationNameId.name
        const info = codeInfo.associatedClassInfo.functionScopes.get(name) ?? cur.functionInfo
        return { methodInfo: info, methodName: name }
    }
    return null
}

function resolveOwningClassKey (
    entry: Readonly<FileIndexEntry>
): string | null {
    const codeInfo = entry.codeInfo
    if (codeInfo == null) {
        return null
    }
    if (codeInfo.globalScopeInfo.classScope != null) {
        return entry.canonicalKey
    }
    if (entry.associatedClassKey != null) {
        return entry.associatedClassKey
    }
    const classdefUri = codeInfo.associatedClassInfo?.classdefInfo?.parentScope.codeInfo.uri
    return classdefUri != null ? canonicalFileKey(classdefUri) : null
}

function collectClassHierarchyGaps (facts: TestClassHierarchyFacts): TestClassificationGap[] {
    const gaps: TestClassificationGap[] = []
    if (facts.ancestors.hasCycle) {
        gaps.push({
            code: 'hierarchy_cycle',
            reason: `Class "${facts.classNode.qualifiedName}" participates in a reachable inheritance cycle.`
        })
    }
    if (facts.ancestors.hasUnknownEdge) {
        if (facts.ancestors.unknownEdges.length > 0) {
            for (const uEdge of facts.ancestors.unknownEdges) {
                gaps.push({
                    code: 'unknown_hierarchy_legality',
                    reason: uEdge.reason,
                    ...(uEdge.uri != null ? { uri: uEdge.uri } : {})
                })
            }
        } else {
            gaps.push({
                code: 'unknown_hierarchy_legality',
                reason: `Undetermined inheritance legality for "${facts.classNode.qualifiedName}".`
            })
        }
    }
    for (const unresolved of facts.unresolvedAncestors) {
        gaps.push({
            code: 'unresolved_superclass',
            reason: `Unresolved superclass "${unresolved.superclassName}" on "${unresolved.subclassName}" could not be resolved in the workspace or MATLAB metadata.`,
            uri: unresolved.subclassUri
        })
    }
    return gaps
}

function classifyPropertyAsTest (
    hierarchy: ClassHierarchyIndex,
    facts: TestClassHierarchyFacts,
    propName: string,
    gaps: TestClassificationGap[]
): TestDeclarationClassification {
    const propAttrs = hierarchy.getWorkspacePropertyAttributes(facts.classNode, propName)
    if (propAttrs == null) {
        gaps.push({
            code: 'unknown_member_attribute',
            reason: `Could not determine property attributes for "${facts.classNode.qualifiedName}.${propName}".`
        })
        return { match: null, gaps }
    }

    const flags: Array<[string, boolean | 'unknown']> = [
        ['TestParameter', propAttrs.isTestParameter],
        ['ClassSetupParameter', propAttrs.isClassSetupParameter],
        ['MethodSetupParameter', propAttrs.isMethodSetupParameter]
    ]
    let isParam = false
    for (const [attrName, value] of flags) {
        if (value === true) {
            isParam = true
        } else if (value === 'unknown') {
            gaps.push({
                code: 'unknown_member_attribute',
                reason: `Property "${facts.classNode.qualifiedName}.${propName}" has undetermined test attribute "${attrName}".`
            })
        }
    }
    if (!isParam) {
        return { match: null, gaps }
    }
    if (facts.isAbstract === 'unknown') {
        gaps.push({
            code: 'unknown_class_attribute',
            reason: `Test class "${facts.classNode.qualifiedName}" has undetermined Abstract attribute.`
        })
    }
    return {
        match: {
            kind: 'unittest_class',
            runnable: facts.isAbstract === false,
            suiteUri: facts.classNode.defUri,
            suiteClassNode: facts.classNode
        },
        gaps
    }
}

/**
 * Classifies one physical declaration (or file/section owner) for test-impact selection,
 * returning typed selection facts and any semantic uncertainty gaps.
 */
export function classifyTestDeclaration (params: {
    readonly entry: Readonly<FileIndexEntry>
    readonly sourceIndex: SourceIndex | null
    readonly symbolKind: SymbolKind
    readonly selectionPosition: Position
    readonly symbolName: string
    readonly hierarchy: ClassHierarchyIndex
}): TestDeclarationClassification {
    const { entry, sourceIndex, symbolKind, selectionPosition, symbolName, hierarchy } = params
    const codeInfo = entry.codeInfo
    if (entry.status !== 'ok' || codeInfo == null) {
        return { match: null, gaps: [] }
    }

    // File or script section owners
    if (symbolKind === SymbolKind.File || symbolKind === SymbolKind.Module) {
        const fileKind = classifyMatlabFileKind(entry, sourceIndex)
        if (fileKind === 'script' && isTestNamedScript(entry.uri)) {
            return {
                match: {
                    kind: 'test_file',
                    runnable: true,
                    suiteUri: entry.uri
                },
                gaps: []
            }
        }
        return { match: null, gaps: [] }
    }

    // Classdef or class member (inline, prototype, external @Class/method.m, or nested inside a method)
    const owningClassKey = resolveOwningClassKey(entry)
    if (owningClassKey != null) {
        const facts = inspectTestClassHierarchy(hierarchy, owningClassKey)
        if (facts == null) {
            return { match: null, gaps: [] }
        }
        const gaps = collectClassHierarchyGaps(facts)
        if (facts.frameworkBaseClass == null) {
            // Only class-based declarations on non-test classes need hierarchy uncertainty reporting.
            return { match: null, gaps }
        }

        if (symbolKind === SymbolKind.Class) {
            if (facts.isAbstract === 'unknown') {
                gaps.push({
                    code: 'unknown_class_attribute',
                    reason: `Test class "${facts.classNode.qualifiedName}" has undetermined Abstract attribute.`
                })
            }
            return {
                match: {
                    kind: 'unittest_class',
                    runnable: facts.isAbstract === false,
                    suiteUri: facts.classNode.defUri,
                    suiteClassNode: facts.classNode
                },
                gaps
            }
        }

        if (symbolKind === SymbolKind.Property) {
            return classifyPropertyAsTest(hierarchy, facts, symbolName, gaps)
        }

        if (symbolKind === SymbolKind.Method || symbolKind === SymbolKind.Function || symbolKind === SymbolKind.Constructor) {
            // Check inline or external method (including nested functions inside it) or prototype in classdef
            const fnScope = findEnclosingFunctionScopeByDeclPosition(codeInfo, selectionPosition)
            let methodInfo: MatlabFunctionInfo | undefined
            let methodName: string | undefined

            if (fnScope != null) {
                const enclosing = findEnclosingClassMethod(codeInfo, fnScope)
                if (enclosing != null) {
                    methodInfo = enclosing.methodInfo
                    methodName = enclosing.methodName
                } else {
                    // File-local helper function outside classdef in a class file -> not a class method
                    return { match: null, gaps: [] }
                }
            } else {
                // Prototype declaration inside classdef methods block
                const classScope = codeInfo.globalScopeInfo.classScope
                const protoMatch = classScope?.functionScopes.get(symbolName)
                if (
                    protoMatch?.prototypeDeclaration != null &&
                    canonicalFileKey(protoMatch.prototypeDeclaration.uri) === entry.canonicalKey &&
                    isPositionWithinRange(selectionPosition, protoMatch.prototypeDeclaration.declarationNameId.range)
                ) {
                    methodInfo = protoMatch
                    methodName = symbolName
                }
            }

            if (methodInfo == null || methodName == null) {
                return { match: null, gaps }
            }

            // Constructors are emitted with SymbolKind.Method in MatlabSymbolTree; check isConstructor explicitly.
            if (methodInfo.isConstructor) {
                if (facts.isAbstract === 'unknown') {
                    gaps.push({
                        code: 'unknown_class_attribute',
                        reason: `Test class "${facts.classNode.qualifiedName}" has undetermined Abstract attribute.`
                    })
                }
                return {
                    match: {
                        kind: 'unittest_class',
                        runnable: facts.isAbstract === false,
                        suiteUri: facts.classNode.defUri,
                        suiteClassNode: facts.classNode
                    },
                    gaps
                }
            }

            // get.<Prop> / set.<Prop> accessors targeting test/setup parameter properties trigger the whole suite.
            const accessorMatch = PROPERTY_ACCESSOR_PREFIX_RE.exec(methodName)
            if (accessorMatch != null) {
                return classifyPropertyAsTest(hierarchy, facts, accessorMatch[1], gaps)
            }

            const attrs = getWorkspaceMethodAttributes(facts.classNode, methodInfo)
            const wholeSuiteFlags: Array<[string, boolean | 'unknown']> = [
                ['TestMethodSetup', attrs.isTestMethodSetup],
                ['TestClassSetup', attrs.isTestClassSetup],
                ['TestMethodTeardown', attrs.isTestMethodTeardown],
                ['TestClassTeardown', attrs.isTestClassTeardown],
                ['TestParameterDefinition', attrs.isTestParameterDefinition]
            ]

            let isWholeSuite = false
            for (const [attrName, value] of wholeSuiteFlags) {
                if (value === true) {
                    isWholeSuite = true
                } else if (value === 'unknown') {
                    gaps.push({
                        code: 'unknown_member_attribute',
                        reason: `Method "${facts.classNode.qualifiedName}.${methodName}" has undetermined test attribute "${attrName}".`
                    })
                }
            }
            if (attrs.isTest === 'unknown') {
                gaps.push({
                    code: 'unknown_member_attribute',
                    reason: `Method "${facts.classNode.qualifiedName}.${methodName}" has undetermined test attribute "Test".`
                })
            }

            if (isWholeSuite) {
                if (facts.isAbstract === 'unknown') {
                    gaps.push({
                        code: 'unknown_class_attribute',
                        reason: `Test class "${facts.classNode.qualifiedName}" has undetermined Abstract attribute.`
                    })
                }
                return {
                    match: {
                        kind: 'unittest_class',
                        runnable: facts.isAbstract === false,
                        suiteUri: facts.classNode.defUri,
                        suiteClassNode: facts.classNode
                    },
                    gaps
                }
            }

            if (attrs.isTest === true) {
                if (facts.isAbstract === 'unknown') {
                    gaps.push({
                        code: 'unknown_class_attribute',
                        reason: `Test class "${facts.classNode.qualifiedName}" has undetermined Abstract attribute.`
                    })
                }
                if (attrs.isAbstract === 'unknown') {
                    gaps.push({
                        code: 'unknown_member_attribute',
                        reason: `Test method "${facts.classNode.qualifiedName}.${methodName}" has undetermined Abstract attribute.`
                    })
                }
                const runnable = facts.isAbstract === false && attrs.isAbstract === false
                return {
                    match: {
                        kind: 'unittest_method',
                        runnable,
                        suiteUri: facts.classNode.defUri,
                        suiteClassNode: facts.classNode,
                        procedure: methodName
                    },
                    gaps
                }
            }

            return { match: null, gaps }
        }

        return { match: null, gaps }
    }

    // Function-based tests (`functiontests(...)`)
    if (symbolKind === SymbolKind.Function) {
        const fnFacts = inspectFunctionBasedTestFacts(codeInfo, sourceIndex)
        const gaps: TestClassificationGap[] = []
        if (fnFacts.isConfirmedSuite) {
            const fnScope = findEnclosingFunctionScopeByDeclPosition(codeInfo, selectionPosition)
            // Only top-level primary or local functions are registered by `functiontests(localfunctions)` (never nested functions).
            if (fnScope != null && fnScope.parentScope === codeInfo.globalScopeInfo) {
                const fnName = fnScope.declarationNameId.name
                if (
                    fnScope.functionInfo.isPublic ||
                    MATLAB_FUNCTION_TEST_NAME_RE.test(fnName) ||
                    MATLAB_FUNCTION_TEST_HOOK_NAMES_LOWER.has(fnName.toLowerCase())
                ) {
                    return {
                        match: {
                            kind: 'function_test',
                            runnable: true,
                            suiteUri: entry.uri
                        },
                        gaps
                    }
                }
            }
            return { match: null, gaps }
        }
        if (fnFacts.isFunctionFile && (fnFacts.hasUnresolvedDispatch || fnFacts.hasFunctionTestsPrimitive)) {
            gaps.push({
                code: 'unresolved_function_test_dispatch',
                reason: fnFacts.hasFunctionTestsPrimitive
                    ? `Function file "${entry.uri}" references functiontests outside its primary function; suite construction cannot be proven.`
                    : `Function file "${entry.uri}" contains dynamic dispatch that could construct a functiontests suite.`
            })
        }
        return { match: null, gaps }
    }

    return { match: null, gaps: [] }
}
