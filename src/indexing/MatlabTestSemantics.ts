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
    const lower = stem.toLowerCase()
    return lower.startsWith('test') || lower.endsWith('test') || lower.endsWith('tests')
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
    if (codeInfo.associatedClassInfo != null || codeInfo.classDefFolder != null) {
        return 'function'
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic || fn.isMethod) {
            return 'function'
        }
    }
    if (sourceIndex == null) {
        return 'empty'
    }

    // Check executable code outside all top-level function definitions by character offset
    // (supports R2024a+ scripts with local functions on the same or separate lines while
    // distinguishing mismatched-name function files).
    const fnSpans: Array<{ start: number, end: number }> = []
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            const start = sourceIndex.positionToOffset(fn.functionScopeInfo.range.start)
            const end = sourceIndex.positionToOffset(fn.functionScopeInfo.range.end)
            if (end > start) {
                fnSpans.push({ start, end })
            }
        }
    }
    let outsideText = sourceIndex.text
    if (fnSpans.length > 0) {
        fnSpans.sort((a, b) => a.start - b.start)
        let built = ''
        let cursor = 0
        for (const span of fnSpans) {
            if (span.start > cursor) {
                built += sourceIndex.text.slice(cursor, span.start)
            }
            if (span.end > cursor) {
                cursor = span.end
            }
        }
        if (cursor < sourceIndex.text.length) {
            built += sourceIndex.text.slice(cursor)
        }
        outsideText = built
    }
    if (hasExecutableMatlabCode(outsideText)) {
        return 'script'
    }
    return codeInfo.globalScopeInfo.functionScopes.size > 0 ? 'function' : 'empty'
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
                const scopedEdge: AncestorUnknownEdge = parentNode?.kind === 'workspace'
                    ? { uri: parentNode.defUri }
                    : (curNode?.kind === 'workspace' ? { uri: curNode.defUri } : {})
                const edgeKey = scopedEdge.uri != null ? canonicalFileKey(scopedEdge.uri) : ''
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
        item => `${item.subclassName} < ${item.superclassName} (${item.cause})`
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
        gaps.push({ code: 'hierarchy_cycle' })
    }
    if (facts.ancestors.hasUnknownEdge) {
        if (facts.ancestors.unknownEdges.length > 0) {
            for (const uEdge of facts.ancestors.unknownEdges) {
                gaps.push({
                    code: 'unknown_hierarchy_legality',
                    ...(uEdge.uri != null ? { uri: uEdge.uri } : {})
                })
            }
        } else {
            gaps.push({ code: 'unknown_hierarchy_legality' })
        }
    }
    for (const unresolved of facts.unresolvedAncestors) {
        gaps.push({
            code: 'unresolved_superclass',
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
        gaps.push({ code: 'unknown_member_attribute' })
        return { match: null, gaps }
    }

    const flags: Array<boolean | 'unknown'> = [
        propAttrs.isTestParameter,
        propAttrs.isClassSetupParameter,
        propAttrs.isMethodSetupParameter
    ]
    let isParam = false
    for (const value of flags) {
        if (value === true) {
            isParam = true
        } else if (value === 'unknown') {
            gaps.push({ code: 'unknown_member_attribute' })
        }
    }
    if (!isParam) {
        return { match: null, gaps }
    }
    if (facts.isAbstract === 'unknown') {
        gaps.push({ code: 'unknown_class_attribute' })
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
                gaps.push({ code: 'unknown_class_attribute' })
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
                    gaps.push({ code: 'unknown_class_attribute' })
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
            const wholeSuiteFlags: Array<boolean | 'unknown'> = [
                attrs.isTestMethodSetup,
                attrs.isTestClassSetup,
                attrs.isTestMethodTeardown,
                attrs.isTestClassTeardown,
                attrs.isTestParameterDefinition
            ]

            let isWholeSuite = false
            for (const value of wholeSuiteFlags) {
                if (value === true) {
                    isWholeSuite = true
                } else if (value === 'unknown') {
                    gaps.push({ code: 'unknown_member_attribute' })
                }
            }
            if (attrs.isTest === 'unknown') {
                gaps.push({ code: 'unknown_member_attribute' })
            }

            if (isWholeSuite) {
                if (facts.isAbstract === 'unknown') {
                    gaps.push({ code: 'unknown_class_attribute' })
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
                    gaps.push({ code: 'unknown_class_attribute' })
                }
                if (attrs.isAbstract === 'unknown') {
                    gaps.push({ code: 'unknown_member_attribute' })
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
            gaps.push({ code: 'unresolved_function_test_dispatch' })
        }
        return { match: null, gaps }
    }

    return { match: null, gaps: [] }
}
