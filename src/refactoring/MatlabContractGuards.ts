// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from '../indexing/FileInfoIndex'
import {
    ClassHierarchyIndex,
    evaluateMethodOverrideLegality,
    ExternalClassNode,
    ExternalMethodMetadata,
    ExternalPropertyMetadata,
    getWorkspaceMethodAttributes,
    WorkspaceClassNode
} from '../indexing/ClassHierarchyIndex'
import { analyzeFileDynamicDispatch } from '../indexing/DynamicDispatchAnalyzer'
import { EMPTY_SCOPE_IMPORT_TABLE, parseScopeImports, ScopeImportTable, SourceIndex } from '../indexing/MatlabSourceRecovery'
import { TargetDescriptor } from '../indexing/CrossFileReferenceEngine'
import { canonicalFileKey, normalizeMatlabSourceText, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

export type ContractGuardOperation = 'delete' | 'rename'

export type ContractReasonCode =
    | 'abstract_member'
    | 'abstract_superclass_contract'
    | 'class_based_unit_test_class'
    | 'class_based_unit_test_method'
    | 'class_based_unit_test_property'
    | 'class_has_subclasses'
    | 'constructor_only_delete'
    | 'external_base_method'
    | 'external_base_property'
    | 'function_based_unit_test'
    | 'function_based_unit_test_hook'
    | 'hierarchy_cycle'
    | 'matlab_special_method'
    | 'missing_class_hierarchy'
    | 'missing_external_metadata'
    | 'missing_workspace_class_node'
    | 'multiple_inheritance_collision'
    | 'overridden_in_subclass'
    | 'overrides_superclass_method'
    | 'property_accessor'
    | 'subclass_member_collision'
    | 'superclass_member_collision'
    | 'unknown_hierarchy_legality'
    | 'unknown_method_attributes'
    | 'unknown_override_legality'
    | 'unknown_property_attributes'
    | 'unknown_superclass_method_attributes'
    | 'unknown_superclass_property_attributes'
    | 'unknown_test_method_attribute'
    | 'unknown_test_property_attribute'
    | 'unresolved_function_test_dispatch'
    | 'unresolved_superclass'
    | 'unsupported_target'

export type ContractGuardResult = { readonly blocked: false } | {
    readonly blocked: true
    readonly status: 'unsupported' | 'partial'
    readonly reasonCode: ContractReasonCode
    readonly reason: string
}

export interface ContractGuardInput {
    readonly operation: ContractGuardOperation
    readonly target: TargetDescriptor
    readonly targetUri: string
    readonly newName?: string
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly hierarchy?: ClassHierarchyIndex
}

const PROPERTY_ACCESSOR_RE = /^(?:get|set)\.[A-Za-z][A-Za-z0-9_]*$/

function isExternalMethodStrictlyPrivate (method: ExternalMethodMetadata): boolean {
    return method.access === 'private'
}

function isExternalPropertyStrictlyPrivate (prop: ExternalPropertyMetadata): boolean {
    return prop.getAccess === 'private' && prop.setAccess === 'private'
}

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
 * Canonical MATLAB lifecycle, handle, serialization, display, indexing, equality/hash,
 * and operator-overload method names dispatched implicitly by the MATLAB runtime.
 */
export const MATLAB_SPECIAL_METHOD_NAMES: ReadonlySet<string> = new Set([
    // Lifecycle, handle, copying, serialization, array construction
    'delete',
    'saveobj',
    'loadobj',
    'copyElement',
    'createArray',
    'empty',
    // Indexing & sizing
    'subsref',
    'subsasgn',
    'subsindex',
    'numArgumentsFromSubscript',
    'end',
    'size',
    'numel',
    'length',
    'ndims',
    'isempty',
    'cat',
    'horzcat',
    'vertcat',
    'reshape',
    'permute',
    'transpose',
    'ctranspose',
    // Modular indexing (matlab.mixin.indexing.*)
    'parenReference',
    'parenAssign',
    'parenDelete',
    'parenListLength',
    'braceReference',
    'braceAssign',
    'braceListLength',
    'dotReference',
    'dotAssign',
    'dotListLength',
    'listModifiedAttributes',
    // Custom display (matlab.mixin.CustomDisplay)
    'disp',
    'display',
    'getHeader',
    'getFooter',
    'getPropertyGroups',
    'displayScalarObject',
    'displayNonScalarObject',
    'displayEmptyObject',
    'displayScalarHandleToDeletedObject',
    // Equality, ordering, dictionary hashing
    'isequal',
    'isequaln',
    'eq',
    'ne',
    'lt',
    'le',
    'gt',
    'ge',
    'keyHash',
    'keyMatch',
    // Arithmetic, logical, bitwise operators
    'plus',
    'minus',
    'uminus',
    'uplus',
    'times',
    'mtimes',
    'rdivide',
    'ldivide',
    'mrdivide',
    'mldivide',
    'power',
    'mpower',
    'and',
    'or',
    'not',
    'colon'
])

function block (
    status: 'unsupported' | 'partial',
    reasonCode: ContractReasonCode,
    reason: string
): ContractGuardResult {
    return { blocked: true, status, reasonCode, reason }
}

function getSourceIndexForGuard (
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    uri: string
): SourceIndex | null {
    const targetKey = canonicalFileKey(uri)
    for (const doc of documentManager.all()) {
        if (canonicalFileKey(doc.uri) === targetKey) {
            return new SourceIndex(normalizeMatlabSourceText(doc.getText()))
        }
    }
    const entry = fileInfoIndex.getEntryByCanonicalKey(targetKey)
    if (entry?.normalizedSourceText != null) {
        return new SourceIndex(entry.normalizedSourceText)
    }
    return null
}

function collectGuardOwnedScopes (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null
): Array<{
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        scopeKey: string
        importTable: ScopeImportTable
        parentFunctionScopes: MatlabFunctionScopeInfo[]
    }> {
    const owned: Array<{
        scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
        scopeKey: string
        importTable: ScopeImportTable
        parentFunctionScopes: MatlabFunctionScopeInfo[]
    }> = []
    const globalImportTable = sourceIndex != null
        ? parseScopeImports(sourceIndex, codeInfo.globalScopeInfo, codeInfo.conditionalBlocks, undefined, codeInfo.uri)
        : EMPTY_SCOPE_IMPORT_TABLE
    owned.push({
        scope: codeInfo.globalScopeInfo,
        scopeKey: 'global',
        importTable: globalImportTable,
        parentFunctionScopes: []
    })

    const visitFn = (
        fnScope: MatlabFunctionScopeInfo,
        parentTable: ScopeImportTable | undefined,
        parents: MatlabFunctionScopeInfo[]
    ): void => {
        const importTable = sourceIndex != null
            ? parseScopeImports(sourceIndex, fnScope, codeInfo.conditionalBlocks, parentTable, codeInfo.uri)
            : EMPTY_SCOPE_IMPORT_TABLE
        const scopeKey = `fn:${fnScope.range.start.line}:${fnScope.range.start.character}:${fnScope.declarationNameId.name}`
        owned.push({
            scope: fnScope,
            scopeKey,
            importTable,
            parentFunctionScopes: parents
        })
        const nextParents = [...parents, fnScope]
        for (const nested of fnScope.functionScopes.values()) {
            if (nested.functionScopeInfo != null) {
                visitFn(nested.functionScopeInfo, importTable, nextParents)
            }
        }
    }

    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.functionScopeInfo != null) {
            visitFn(fn.functionScopeInfo, undefined, [])
        }
    }
    const classScope = codeInfo.globalScopeInfo.classScope
    if (classScope != null) {
        for (const method of classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null) {
                visitFn(method.functionScopeInfo, undefined, [])
            }
        }
    }
    return owned
}

export type FunctionBasedTestDetection = 'confirmed' | 'unresolved' | 'no'

/**
 * Classifies whether a MATLAB `.m` file participates in function-based unit tests,
 * covering direct calls (`functiontests(localfunctions)`), indirect variable flow
 * (`f = localfunctions; tests = functiontests(f)`), literal string dispatch
 * (`feval('localfunctions')`, `feval('functiontests', f)`, `str2func('functiontests')`),
 * and failing closed (`'unresolved'`) on unclassifiable dynamic dispatch (`feval(fn)`, `eval(...)`).
 */
export function inspectFunctionBasedTestFile (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): FunctionBasedTestDetection {
    const visitScope = (scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): boolean => {
        if (
            scope.functionOrUnboundReferences.has('functiontests') ||
            scope.functionOrUnboundReferences.has('localfunctions')
        ) {
            return true
        }
        for (const fn of scope.functionScopes.values()) {
            if (fn.functionScopeInfo != null && visitScope(fn.functionScopeInfo)) {
                return true
            }
        }
        return false
    }

    if (visitScope(codeInfo.globalScopeInfo)) {
        return 'confirmed'
    }

    const classScope = codeInfo.globalScopeInfo.classScope
    if (classScope != null) {
        for (const method of classScope.functionScopes.values()) {
            if (method.functionScopeInfo != null && visitScope(method.functionScopeInfo)) {
                return 'confirmed'
            }
        }
    }

    if (sourceIndex != null) {
        const ownedScopes = collectGuardOwnedScopes(codeInfo, sourceIndex)
        const fileFsPath = tryGetNormalizedFsPath(codeInfo.uri) ?? ''
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)
        if (dynamic.hasFunctionTestPrimitive) {
            return 'confirmed'
        }
        if (dynamic.hasUnresolvedFunctionTestDispatch) {
            return 'unresolved'
        }
    }

    return 'no'
}

/**
 * Detects whether a MATLAB `.m` file participates in function-based unit tests.
 */
export function isFunctionBasedTestFile (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): boolean {
    return inspectFunctionBasedTestFile(codeInfo, sourceIndex) !== 'no'
}

interface AncestorWalkResult {
    readonly workspaceAncestors: readonly WorkspaceClassNode[]
    readonly externalAncestors: readonly ExternalClassNode[]
    readonly ancestorKeys: ReadonlySet<string>
    readonly hasCycle: boolean
    readonly hasUnknownEdge: boolean
    readonly unknownReason?: string
}

/**
 * Walks all transitive superclasses (both workspace and external MVM intermediaries)
 * upward from `classKey`, detecting upward cycles and unknown inheritance edges.
 */
function collectTransitiveAncestors (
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

    const dfs = (curKey: string): void => {
        const edges = hierarchy.getDirectParentEdges(curKey)
        for (const edge of edges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            if (edge.legality === 'unknown') {
                hasUnknownEdge = true
                if (unknownReason == null) {
                    unknownReason = edge.reason ?? `Undetermined inheritance legality for "${edge.rawBaseName}".`
                }
            }
            if (activeStack.has(edge.parentKey)) {
                hasCycle = true
                continue
            }
            const parentNode = hierarchy.getNode(edge.parentKey)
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
        unknownReason
    }
}

function getUnresolvedSuperclassesOnAncestors (
    hierarchy: ClassHierarchyIndex,
    classKey: string,
    ancestorKeys: ReadonlySet<string>
): string[] {
    const allUnresolved = hierarchy.getUnresolvedSuperclasses()
    const matching: string[] = []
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
            matching.push(`${item.subclassName} < ${item.superclassName} (${item.reason})`)
        }
    }
    return matching
}

function isTestClass (hierarchy: ClassHierarchyIndex, classKey: string): string | null {
    for (const testBase of MATLAB_TEST_BASE_CLASSES) {
        if (hierarchy.hasTransitiveAncestorByName(classKey, testBase)) {
            return testBase
        }
    }
    return null
}

function checkMethodTestAttributes (
    classNode: WorkspaceClassNode,
    methodName: string
): ContractGuardResult | null {
    const methodInfo = classNode.classInfo.functionScopes.get(methodName)
    if (methodInfo == null) {
        return block(
            'partial',
            'unknown_method_attributes',
            `Could not determine method attributes for "${classNode.qualifiedName}.${methodName}".`
        )
    }
    const attrs = getWorkspaceMethodAttributes(classNode, methodInfo)

    const testFlags: Array<[string, boolean | 'unknown']> = [
        ['Test', attrs.isTest],
        ['TestMethodSetup', attrs.isTestMethodSetup],
        ['TestClassSetup', attrs.isTestClassSetup],
        ['TestMethodTeardown', attrs.isTestMethodTeardown],
        ['TestClassTeardown', attrs.isTestClassTeardown],
        ['TestParameterDefinition', attrs.isTestParameterDefinition]
    ]
    for (const [attrName, val] of testFlags) {
        if (val === true) {
            return block(
                'unsupported',
                'class_based_unit_test_method',
                `Method "${classNode.qualifiedName}.${methodName}" has MATLAB test attribute "${attrName}" and is invoked dynamically by the test framework.`
            )
        }
        if (val === 'unknown') {
            return block(
                'partial',
                'unknown_test_method_attribute',
                `Method "${classNode.qualifiedName}.${methodName}" has undetermined test attribute "${attrName}".`
            )
        }
    }

    return null
}

function checkPropertyTestAttributes (
    hierarchy: ClassHierarchyIndex,
    classNode: WorkspaceClassNode,
    propName: string
): ContractGuardResult | null {
    const attrs = hierarchy.getWorkspacePropertyAttributes(classNode, propName)
    if (attrs == null) {
        return block(
            'partial',
            'unknown_property_attributes',
            `Could not determine property attributes for "${classNode.qualifiedName}.${propName}".`
        )
    }

    const paramFlags: Array<[string, boolean | 'unknown']> = [
        ['TestParameter', attrs.isTestParameter],
        ['ClassSetupParameter', attrs.isClassSetupParameter],
        ['MethodSetupParameter', attrs.isMethodSetupParameter]
    ]
    for (const [attrName, val] of paramFlags) {
        if (val === true) {
            return block(
                'unsupported',
                'class_based_unit_test_property',
                `Property "${classNode.qualifiedName}.${propName}" has MATLAB test attribute "${attrName}" and is bound dynamically by the test framework.`
            )
        }
        if (val === 'unknown') {
            return block(
                'partial',
                'unknown_test_property_attribute',
                `Property "${classNode.qualifiedName}.${propName}" has undetermined test attribute "${attrName}".`
            )
        }
    }

    return null
}

function evaluateClassGuards (
    operation: ContractGuardOperation,
    classKey: string,
    selectedDeclarationKind: string,
    hierarchy: ClassHierarchyIndex | undefined
): ContractGuardResult {
    // Constructor-only deletion is refused; whole-class deletion (selectedDeclarationKind === 'classdef') is allowed.
    if (operation === 'delete' && selectedDeclarationKind === 'constructor') {
        return block(
            'unsupported',
            'constructor_only_delete',
            'Cannot delete only the class constructor; select the classdef declaration to delete the entire class.'
        )
    }

    if (hierarchy == null) {
        return block(
            'partial',
            'missing_class_hierarchy',
            'Class hierarchy index is required to verify inheritance and test-framework contracts.'
        )
    }

    const classNode = hierarchy.getWorkspaceClass(classKey)
    if (classNode == null) {
        return block(
            'partial',
            'missing_workspace_class_node',
            'Class definition could not be resolved in the class hierarchy index.'
        )
    }

    const ancestors = collectTransitiveAncestors(hierarchy, classKey)
    const subResult = hierarchy.getTransitiveSubclasses(classKey)
    const reachableSubKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
    const depUnresolved = hierarchy.getDependentUnresolvedSuperclasses(classKey, reachableSubKeys)
    const ancUnresolved = getUnresolvedSuperclassesOnAncestors(hierarchy, classKey, ancestors.ancestorKeys)

    if (ancestors.hasCycle || subResult.cycles.length > 0) {
        return block(
            'partial',
            'hierarchy_cycle',
            `Class "${classNode.qualifiedName}" participates in a reachable inheritance cycle.`
        )
    }
    if (ancestors.hasUnknownEdge || subResult.hasUnknownEdgeLegality) {
        return block(
            'partial',
            'unknown_hierarchy_legality',
            ancestors.unknownReason ?? subResult.unknownReasons[0] ?? `Undetermined inheritance legality for "${classNode.qualifiedName}".`
        )
    }
    if (depUnresolved.length > 0 || ancUnresolved.length > 0) {
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].reason})`
        return block(
            'partial',
            'unresolved_superclass',
            `Cannot verify class contracts for "${classNode.qualifiedName}" due to unresolved superclass: ${detail}.`
        )
    }

    for (const extAnc of ancestors.externalAncestors) {
        if (extAnc.metadata == null) {
            return block(
                'partial',
                'missing_external_metadata',
                `Missing MVM metadata for external superclass "${extAnc.qualifiedName}".`
            )
        }
    }

    // Class-based unit tests: subclasses of matlab.unittest/perftest/uitest.TestCase are discovered dynamically.
    const testBase = isTestClass(hierarchy, classKey)
    if (testBase != null) {
        return block(
            'unsupported',
            'class_based_unit_test_class',
            `Class "${classNode.qualifiedName}" inherits from "${testBase}" and is discovered dynamically by MATLAB unit-test runners.`
        )
    }

    if (operation === 'delete') {
        // Also check whether the class directly declares any Test*/TestParameter attributes even if not inheriting TestCase
        for (const methodName of classNode.classInfo.functionScopes.keys()) {
            const methodTestGuard = checkMethodTestAttributes(classNode, methodName)
            if (methodTestGuard != null) {
                return methodTestGuard
            }
        }
        for (const propName of classNode.classInfo.properties.keys()) {
            const propTestGuard = checkPropertyTestAttributes(hierarchy, classNode, propName)
            if (propTestGuard != null) {
                return propTestGuard
            }
        }

        // Guard against deleting a class that still has subclasses (redundant with Pass 1 baseClasses check)
        if (subResult.subclasses.length > 0) {
            return block(
                'unsupported',
                'class_has_subclasses',
                `Class "${classNode.qualifiedName}" has ${subResult.subclasses.length} subclass(es) in the workspace.`
            )
        }
    }

    return { blocked: false }
}

function evaluateMethodGuards (
    operation: ContractGuardOperation,
    classKey: string,
    methodName: string,
    newName: string | undefined,
    hierarchy: ClassHierarchyIndex | undefined
): ContractGuardResult {
    // Property accessor check (bidirectional for rename)
    if (PROPERTY_ACCESSOR_RE.test(methodName)) {
        return block(
            'unsupported',
            'property_accessor',
            `Method "${methodName}" is a MATLAB property accessor and cannot be ${operation}d directly.`
        )
    }
    if (operation === 'rename' && newName != null && PROPERTY_ACCESSOR_RE.test(newName)) {
        return block(
            'unsupported',
            'property_accessor',
            `Target name "${newName}" conflicts with MATLAB property accessor syntax.`
        )
    }

    // MATLAB lifecycle & operator overloads (bidirectional for rename)
    if (MATLAB_SPECIAL_METHOD_NAMES.has(methodName)) {
        return block(
            'unsupported',
            'matlab_special_method',
            `Method "${methodName}" is a MATLAB lifecycle, indexing, display, or operator-overload method invoked implicitly by the runtime.`
        )
    }
    if (operation === 'rename' && newName != null && MATLAB_SPECIAL_METHOD_NAMES.has(newName)) {
        return block(
            'unsupported',
            'matlab_special_method',
            `Renaming method "${methodName}" to "${newName}" would collide with a MATLAB lifecycle, indexing, display, or operator-overload contract.`
        )
    }

    if (hierarchy == null) {
        return block(
            'partial',
            'missing_class_hierarchy',
            'Class hierarchy index is required to verify method inheritance and test-framework contracts.'
        )
    }

    const classNode = hierarchy.getWorkspaceClass(classKey)
    if (classNode == null) {
        return block(
            'partial',
            'missing_workspace_class_node',
            'Defining class could not be resolved in the class hierarchy index.'
        )
    }

    // Check method test attributes (Test, TestMethodSetup, TestClassSetup, TestMethodTeardown, TestClassTeardown, TestParameterDefinition)
    const testGuard = checkMethodTestAttributes(classNode, methodName)
    if (testGuard != null) {
        return testGuard
    }

    const methodInfo = classNode.classInfo.functionScopes.get(methodName)
    if (methodInfo == null) {
        return block(
            'partial',
            'unknown_method_attributes',
            `Could not determine attributes for "${classNode.qualifiedName}.${methodName}".`
        )
    }
    const attrs = getWorkspaceMethodAttributes(classNode, methodInfo)

    if (attrs.isAbstract === true) {
        return block(
            'unsupported',
            'abstract_member',
            `Method "${classNode.qualifiedName}.${methodName}" is Abstract and defines an inheritance contract.`
        )
    }
    if (
        attrs.isAbstract === 'unknown' ||
        attrs.isSealed === 'unknown' ||
        attrs.isStatic === 'unknown' ||
        attrs.accessLevel === 'unknown'
    ) {
        return block(
            'partial',
            'unknown_method_attributes',
            `Method "${classNode.qualifiedName}.${methodName}" has undetermined Abstract/Sealed/Static/Access attributes.`
        )
    }

    const ancestors = collectTransitiveAncestors(hierarchy, classKey)
    const subResult = hierarchy.getTransitiveSubclasses(classKey)
    const reachableSubKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
    const depUnresolved = hierarchy.getDependentUnresolvedSuperclasses(classKey, reachableSubKeys)
    const ancUnresolved = getUnresolvedSuperclassesOnAncestors(hierarchy, classKey, ancestors.ancestorKeys)

    if (ancestors.hasCycle || subResult.cycles.length > 0) {
        return block(
            'partial',
            'hierarchy_cycle',
            `Class "${classNode.qualifiedName}" participates in a reachable inheritance cycle.`
        )
    }
    if (ancestors.hasUnknownEdge || subResult.hasUnknownEdgeLegality) {
        return block(
            'partial',
            'unknown_hierarchy_legality',
            ancestors.unknownReason ?? subResult.unknownReasons[0] ?? `Undetermined inheritance legality for "${classNode.qualifiedName}".`
        )
    }
    if (depUnresolved.length > 0 || ancUnresolved.length > 0) {
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].reason})`
        return block(
            'partial',
            'unresolved_superclass',
            `Cannot verify method contracts for "${classNode.qualifiedName}.${methodName}" due to unresolved superclass: ${detail}.`
        )
    }

    // Check upward contracts: implementing an Abstract superclass method, overriding a superclass method,
    // or matching an external MVM base-class method (for both oldName and newName on rename).
    const namesToCheck = operation === 'rename' && newName != null
        ? [methodName, newName]
        : [methodName]

    for (const checkName of namesToCheck) {
        for (const extAnc of ancestors.externalAncestors) {
            const meta = extAnc.metadata
            if (meta == null) {
                return block(
                    'partial',
                    'missing_external_metadata',
                    `Missing MVM metadata for external superclass "${extAnc.qualifiedName}".`
                )
            }
            if (meta.abstractMethods.includes(checkName) || meta.abstractProperties.includes(checkName)) {
                return block(
                    'unsupported',
                    'abstract_superclass_contract',
                    `Method "${checkName}" conflicts with Abstract contract declared by external superclass "${extAnc.qualifiedName}".`
                )
            }
            if (meta.methods.some(m => m.name === checkName && !isExternalMethodStrictlyPrivate(m))) {
                return block(
                    'unsupported',
                    'external_base_method',
                    `Method "${checkName}" overlaps with external base-class method "${extAnc.qualifiedName}.${checkName}".`
                )
            }
            if (meta.properties.some(p => p.name === checkName && !isExternalPropertyStrictlyPrivate(p))) {
                return block(
                    'unsupported',
                    'external_base_property',
                    `Method "${checkName}" collides with external base-class property "${extAnc.qualifiedName}.${checkName}".`
                )
            }
        }

        for (const wsAnc of ancestors.workspaceAncestors) {
            const ancMethodInfo = wsAnc.classInfo.functionScopes.get(checkName)
            if (ancMethodInfo == null) {
                continue
            }
            const ancAttrs = getWorkspaceMethodAttributes(wsAnc, ancMethodInfo)
            if (ancAttrs.isAbstract === 'unknown' || ancAttrs.accessLevel === 'unknown') {
                return block(
                    'partial',
                    'unknown_superclass_method_attributes',
                    `Superclass "${wsAnc.qualifiedName}.${checkName}" has undetermined method attributes.`
                )
            }
            if (ancAttrs.isAbstract) {
                return block(
                    'unsupported',
                    'abstract_superclass_contract',
                    `Method "${classNode.qualifiedName}.${checkName}" implements Abstract method declared by superclass "${wsAnc.qualifiedName}".`
                )
            }
            // If superclass method is accessible to this subclass (non-private), deleting/renaming
            // this override would alter polymorphic or inherited static dispatch!
            if (ancAttrs.isStrictlyPrivateAccess !== true) {
                return block(
                    'unsupported',
                    'overrides_superclass_method',
                    `Method "${classNode.qualifiedName}.${checkName}" overrides or shadows superclass method "${wsAnc.qualifiedName}.${checkName}".`
                )
            }
        }
    }

    // Check downward overrides/collisions in subclasses
    if (attrs.isStrictlyPrivateAccess !== true && !attrs.isSealed) {
        for (const subNode of subResult.subclasses) {
            if (!subNode.classInfo.functionScopes.has(methodName)) {
                continue
            }
            const ancestorsBelowBase = subResult.ancestorsBelowRootBySubclass.get(subNode.canonicalKey) ?? new Set<string>()
            const legality = evaluateMethodOverrideLegality(attrs, ancestorsBelowBase, classNode.qualifiedName)
            if (legality === 'legal') {
                return block(
                    'unsupported',
                    'overridden_in_subclass',
                    `Method "${classNode.qualifiedName}.${methodName}" is overridden or shadowed by subclass "${subNode.qualifiedName}".`
                )
            }
            if (legality === 'unknown') {
                return block(
                    'partial',
                    'unknown_override_legality',
                    `Cannot determine whether subclass "${subNode.qualifiedName}.${methodName}" legally overrides "${classNode.qualifiedName}.${methodName}".`
                )
            }
        }
    }

    // On rename, check upward workspace-ancestor non-method collisions (properties, events, enumerations),
    // and for non-strictly-private base methods also check downward subclasses AND their multiple-inheritance
    // sibling ancestor branches (`C < A & B` where `B` or an external ancestor defines `newName`).
    // Strictly private base methods are invisible to subclasses, so independent subclass members do not collide.
    if (operation === 'rename' && newName != null) {
        for (const wsAnc of ancestors.workspaceAncestors) {
            if (wsAnc.classInfo.properties.has(newName)) {
                const ancPropAttrs = hierarchy.getWorkspacePropertyAttributes(wsAnc, newName)
                if (ancPropAttrs == null || ancPropAttrs.isStrictlyPrivateAccess === 'unknown') {
                    return block(
                        'partial',
                        'unknown_superclass_property_attributes',
                        `Superclass "${wsAnc.qualifiedName}.${newName}" has undetermined property access attributes.`
                    )
                }
                if (!ancPropAttrs.isStrictlyPrivateAccess) {
                    return block(
                        'unsupported',
                        'superclass_member_collision',
                        `Renaming method "${classNode.qualifiedName}.${methodName}" to "${newName}" collides with superclass property "${wsAnc.qualifiedName}.${newName}".`
                    )
                }
            }
            if (wsAnc.events.some(e => e.name === newName) || wsAnc.classInfo.enumerations.has(newName)) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming method "${classNode.qualifiedName}.${methodName}" to "${newName}" collides with superclass member "${wsAnc.qualifiedName}.${newName}".`
                )
            }
        }
        if (attrs.isStrictlyPrivateAccess !== true) {
            for (const subNode of subResult.subclasses) {
                if (
                    subNode.classInfo.functionScopes.has(newName) ||
                    subNode.classInfo.properties.has(newName) ||
                    subNode.events.some(e => e.name === newName) ||
                    subNode.classInfo.enumerations.has(newName)
                ) {
                    return block(
                        'unsupported',
                        'subclass_member_collision',
                        `Renaming method "${classNode.qualifiedName}.${methodName}" to "${newName}" collides with subclass member "${subNode.qualifiedName}.${newName}".`
                    )
                }
                // Check multiple-inheritance sibling ancestor branches on `subNode` (`C < A & B`)
                const subAncestors = collectTransitiveAncestors(hierarchy, subNode.canonicalKey)
                if (subAncestors.hasCycle || subAncestors.hasUnknownEdge) {
                    return block(
                        'partial',
                        'unknown_hierarchy_legality',
                        subAncestors.unknownReason ?? `Cannot verify multiple-inheritance branches for subclass "${subNode.qualifiedName}".`
                    )
                }
                for (const sibAnc of subAncestors.workspaceAncestors) {
                    if (sibAnc.canonicalKey === classKey || ancestors.ancestorKeys.has(sibAnc.canonicalKey)) {
                        continue
                    }
                    const sibMethod = sibAnc.classInfo.functionScopes.get(newName)
                    if (sibMethod != null) {
                        const sibAttrs = getWorkspaceMethodAttributes(sibAnc, sibMethod)
                        if (sibAttrs.isStrictlyPrivateAccess === 'unknown') {
                            return block(
                                'partial',
                                'unknown_superclass_method_attributes',
                                `Sibling superclass "${sibAnc.qualifiedName}.${newName}" has undetermined method access attributes.`
                            )
                        }
                        if (!sibAttrs.isStrictlyPrivateAccess) {
                            return block(
                                'unsupported',
                                'multiple_inheritance_collision',
                                `Renaming "${classNode.qualifiedName}.${methodName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with "${sibAnc.qualifiedName}.${newName}".`
                            )
                        }
                    }
                    if (sibAnc.classInfo.properties.has(newName)) {
                        const sibPropAttrs = hierarchy.getWorkspacePropertyAttributes(sibAnc, newName)
                        if (sibPropAttrs == null || sibPropAttrs.isStrictlyPrivateAccess === 'unknown') {
                            return block(
                                'partial',
                                'unknown_superclass_property_attributes',
                                `Sibling superclass "${sibAnc.qualifiedName}.${newName}" has undetermined property access attributes.`
                            )
                        }
                        if (!sibPropAttrs.isStrictlyPrivateAccess) {
                            return block(
                                'unsupported',
                                'multiple_inheritance_collision',
                                `Renaming "${classNode.qualifiedName}.${methodName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with property "${sibAnc.qualifiedName}.${newName}".`
                            )
                        }
                    }
                    if (sibAnc.events.some(e => e.name === newName) || sibAnc.classInfo.enumerations.has(newName)) {
                        return block(
                            'unsupported',
                            'multiple_inheritance_collision',
                            `Renaming "${classNode.qualifiedName}.${methodName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with "${sibAnc.qualifiedName}.${newName}".`
                        )
                    }
                }
                for (const sibExt of subAncestors.externalAncestors) {
                    const sibMeta = sibExt.metadata
                    if (sibMeta == null) {
                        return block(
                            'partial',
                            'missing_external_metadata',
                            `Missing MVM metadata for sibling external superclass "${sibExt.qualifiedName}" of "${subNode.qualifiedName}".`
                        )
                    }
                    if (
                        sibMeta.methods.some(m => m.name === newName && !isExternalMethodStrictlyPrivate(m)) ||
                        sibMeta.properties.some(p => p.name === newName && !isExternalPropertyStrictlyPrivate(p)) ||
                        sibMeta.abstractMethods.includes(newName) ||
                        sibMeta.abstractProperties.includes(newName)
                    ) {
                        return block(
                            'unsupported',
                            'multiple_inheritance_collision',
                            `Renaming "${classNode.qualifiedName}.${methodName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with external superclass "${sibExt.qualifiedName}.${newName}".`
                        )
                    }
                }
            }
        }
    }

    return { blocked: false }
}

function evaluatePropertyGuards (
    operation: ContractGuardOperation,
    classKey: string,
    propName: string,
    newName: string | undefined,
    hierarchy: ClassHierarchyIndex | undefined
): ContractGuardResult {
    if (hierarchy == null) {
        return block(
            'partial',
            'missing_class_hierarchy',
            'Class hierarchy index is required to verify property inheritance and test-framework contracts.'
        )
    }

    const classNode = hierarchy.getWorkspaceClass(classKey)
    if (classNode == null) {
        return block(
            'partial',
            'missing_workspace_class_node',
            'Defining class could not be resolved in the class hierarchy index.'
        )
    }

    const testGuard = checkPropertyTestAttributes(hierarchy, classNode, propName)
    if (testGuard != null) {
        return testGuard
    }

    const attrs = hierarchy.getWorkspacePropertyAttributes(classNode, propName)
    if (attrs == null) {
        return block(
            'partial',
            'unknown_property_attributes',
            `Could not determine attributes for property "${classNode.qualifiedName}.${propName}".`
        )
    }
    if (attrs.isAbstract === true) {
        return block(
            'unsupported',
            'abstract_member',
            `Property "${classNode.qualifiedName}.${propName}" is Abstract and defines an inheritance contract.`
        )
    }
    if (attrs.isAbstract === 'unknown' || attrs.isConstant === 'unknown' || attrs.isStrictlyPrivateAccess === 'unknown') {
        return block(
            'partial',
            'unknown_property_attributes',
            `Property "${classNode.qualifiedName}.${propName}" has undetermined Abstract/Constant/Access attributes.`
        )
    }

    const ancestors = collectTransitiveAncestors(hierarchy, classKey)
    const subResult = hierarchy.getTransitiveSubclasses(classKey)
    const reachableSubKeys = new Set<string>(subResult.subclasses.map(s => s.canonicalKey))
    const depUnresolved = hierarchy.getDependentUnresolvedSuperclasses(classKey, reachableSubKeys)
    const ancUnresolved = getUnresolvedSuperclassesOnAncestors(hierarchy, classKey, ancestors.ancestorKeys)

    if (ancestors.hasCycle || subResult.cycles.length > 0) {
        return block(
            'partial',
            'hierarchy_cycle',
            `Class "${classNode.qualifiedName}" participates in a reachable inheritance cycle.`
        )
    }
    if (ancestors.hasUnknownEdge || subResult.hasUnknownEdgeLegality) {
        return block(
            'partial',
            'unknown_hierarchy_legality',
            ancestors.unknownReason ?? subResult.unknownReasons[0] ?? `Undetermined inheritance legality for "${classNode.qualifiedName}".`
        )
    }
    if (depUnresolved.length > 0 || ancUnresolved.length > 0) {
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].reason})`
        return block(
            'partial',
            'unresolved_superclass',
            `Cannot verify property contracts for "${classNode.qualifiedName}.${propName}" due to unresolved superclass: ${detail}.`
        )
    }

    const namesToCheck = operation === 'rename' && newName != null
        ? [propName, newName]
        : [propName]

    for (const checkName of namesToCheck) {
        for (const extAnc of ancestors.externalAncestors) {
            const meta = extAnc.metadata
            if (meta == null) {
                return block(
                    'partial',
                    'missing_external_metadata',
                    `Missing MVM metadata for external superclass "${extAnc.qualifiedName}".`
                )
            }
            if (meta.abstractProperties.includes(checkName) || meta.abstractMethods.includes(checkName)) {
                return block(
                    'unsupported',
                    'abstract_superclass_contract',
                    `Property "${checkName}" conflicts with Abstract contract declared by external superclass "${extAnc.qualifiedName}".`
                )
            }
            if (meta.properties.some(p => p.name === checkName && !isExternalPropertyStrictlyPrivate(p))) {
                return block(
                    'unsupported',
                    'external_base_property',
                    `Property "${checkName}" overlaps with external base-class property "${extAnc.qualifiedName}.${checkName}".`
                )
            }
            if (meta.methods.some(m => m.name === checkName && !isExternalMethodStrictlyPrivate(m))) {
                return block(
                    'unsupported',
                    'external_base_method',
                    `Property "${checkName}" collides with external base-class method "${extAnc.qualifiedName}.${checkName}".`
                )
            }
        }

        for (const wsAnc of ancestors.workspaceAncestors) {
            if (operation === 'rename' && checkName === newName) {
                const ancMethod = wsAnc.classInfo.functionScopes.get(checkName)
                if (ancMethod != null) {
                    const ancMethodAttrs = getWorkspaceMethodAttributes(wsAnc, ancMethod)
                    if (ancMethodAttrs.isStrictlyPrivateAccess === 'unknown') {
                        return block(
                            'partial',
                            'unknown_superclass_method_attributes',
                            `Superclass "${wsAnc.qualifiedName}.${checkName}" has undetermined method access attributes.`
                        )
                    }
                    if (!ancMethodAttrs.isStrictlyPrivateAccess) {
                        return block(
                            'unsupported',
                            'superclass_member_collision',
                            `Renaming property "${classNode.qualifiedName}.${propName}" to "${checkName}" collides with superclass method "${wsAnc.qualifiedName}.${checkName}".`
                        )
                    }
                }
                if (
                    wsAnc.events.some(e => e.name === checkName) ||
                    wsAnc.classInfo.enumerations.has(checkName)
                ) {
                    return block(
                        'unsupported',
                        'superclass_member_collision',
                        `Renaming property "${classNode.qualifiedName}.${propName}" to "${checkName}" collides with superclass member "${wsAnc.qualifiedName}.${checkName}".`
                    )
                }
            }
            if (!wsAnc.classInfo.properties.has(checkName)) {
                continue
            }
            const ancAttrs = hierarchy.getWorkspacePropertyAttributes(wsAnc, checkName)
            if (ancAttrs == null || ancAttrs.isAbstract === 'unknown') {
                return block(
                    'partial',
                    'unknown_superclass_property_attributes',
                    `Superclass "${wsAnc.qualifiedName}.${checkName}" has undetermined property attributes.`
                )
            }
            if (ancAttrs.isAbstract) {
                return block(
                    'unsupported',
                    'abstract_superclass_contract',
                    `Property "${classNode.qualifiedName}.${checkName}" implements Abstract property declared by superclass "${wsAnc.qualifiedName}".`
                )
            }
            if (operation === 'rename' && checkName === newName && ancAttrs.isStrictlyPrivateAccess !== true) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming property "${classNode.qualifiedName}.${propName}" to "${checkName}" collides with superclass property "${wsAnc.qualifiedName}.${checkName}".`
                )
            }
        }
    }

    // Strictly private base properties are invisible to subclasses (legal to share names with independent
    // subclass members per MathWorks docs). For non-private properties, check subclasses and sibling branches.
    if (operation === 'rename' && newName != null && !attrs.isStrictlyPrivateAccess) {
        for (const subNode of subResult.subclasses) {
            if (
                subNode.classInfo.properties.has(newName) ||
                subNode.classInfo.functionScopes.has(newName) ||
                subNode.events.some(e => e.name === newName) ||
                subNode.classInfo.enumerations.has(newName)
            ) {
                return block(
                    'unsupported',
                    'subclass_member_collision',
                    `Renaming property "${classNode.qualifiedName}.${propName}" to "${newName}" collides with subclass member "${subNode.qualifiedName}.${newName}".`
                )
            }
            const subAncestors = collectTransitiveAncestors(hierarchy, subNode.canonicalKey)
            if (subAncestors.hasCycle || subAncestors.hasUnknownEdge) {
                return block(
                    'partial',
                    'unknown_hierarchy_legality',
                    subAncestors.unknownReason ?? `Cannot verify multiple-inheritance branches for subclass "${subNode.qualifiedName}".`
                )
            }
            for (const sibAnc of subAncestors.workspaceAncestors) {
                if (sibAnc.canonicalKey === classKey || ancestors.ancestorKeys.has(sibAnc.canonicalKey)) {
                    continue
                }
                const sibMethod = sibAnc.classInfo.functionScopes.get(newName)
                if (sibMethod != null) {
                    const sibAttrs = getWorkspaceMethodAttributes(sibAnc, sibMethod)
                    if (sibAttrs.isStrictlyPrivateAccess === 'unknown') {
                        return block(
                            'partial',
                            'unknown_superclass_method_attributes',
                            `Sibling superclass "${sibAnc.qualifiedName}.${newName}" has undetermined method access attributes.`
                        )
                    }
                    if (!sibAttrs.isStrictlyPrivateAccess) {
                        return block(
                            'unsupported',
                            'multiple_inheritance_collision',
                            `Renaming property "${classNode.qualifiedName}.${propName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with "${sibAnc.qualifiedName}.${newName}".`
                        )
                    }
                }
                if (sibAnc.classInfo.properties.has(newName)) {
                    const sibPropAttrs = hierarchy.getWorkspacePropertyAttributes(sibAnc, newName)
                    if (sibPropAttrs == null || sibPropAttrs.isStrictlyPrivateAccess === 'unknown') {
                        return block(
                            'partial',
                            'unknown_superclass_property_attributes',
                            `Sibling superclass "${sibAnc.qualifiedName}.${newName}" has undetermined property access attributes.`
                        )
                    }
                    if (!sibPropAttrs.isStrictlyPrivateAccess) {
                        return block(
                            'unsupported',
                            'multiple_inheritance_collision',
                            `Renaming property "${classNode.qualifiedName}.${propName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with property "${sibAnc.qualifiedName}.${newName}".`
                        )
                    }
                }
                if (sibAnc.events.some(e => e.name === newName) || sibAnc.classInfo.enumerations.has(newName)) {
                    return block(
                        'unsupported',
                        'multiple_inheritance_collision',
                        `Renaming property "${classNode.qualifiedName}.${propName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with "${sibAnc.qualifiedName}.${newName}".`
                    )
                }
            }
            for (const sibExt of subAncestors.externalAncestors) {
                const sibMeta = sibExt.metadata
                if (sibMeta == null) {
                    return block(
                        'partial',
                        'missing_external_metadata',
                        `Missing MVM metadata for sibling external superclass "${sibExt.qualifiedName}" of "${subNode.qualifiedName}".`
                    )
                }
                if (
                    sibMeta.methods.some(m => m.name === newName && !isExternalMethodStrictlyPrivate(m)) ||
                    sibMeta.properties.some(p => p.name === newName && !isExternalPropertyStrictlyPrivate(p)) ||
                    sibMeta.abstractMethods.includes(newName) ||
                    sibMeta.abstractProperties.includes(newName)
                ) {
                    return block(
                        'unsupported',
                        'multiple_inheritance_collision',
                        `Renaming property "${classNode.qualifiedName}.${propName}" to "${newName}" causes a multiple-inheritance conflict in "${subNode.qualifiedName}" with external superclass "${sibExt.qualifiedName}.${newName}".`
                    )
                }
            }
        }
    }

    return { blocked: false }
}

/**
 * Shared MATLAB implicit-contract guard service applied to BOTH safe delete (Wave 5)
 * and cross-file rename (Wave 6).
 */
export function evaluateMatlabContractGuards (input: ContractGuardInput): ContractGuardResult {
    const { operation, target, targetUri, newName, fileInfoIndex, hierarchy } = input

    if (target.kind === 'none') {
        return { blocked: false }
    }

    if (target.kind === 'unsupported') {
        return block('unsupported', 'unsupported_target', target.reason)
    }

    // Property accessor selected directly
    if (target.selectedDeclarationKind === 'property_accessor') {
        return block(
            'unsupported',
            'property_accessor',
            `Property accessor symbols cannot be ${operation}d directly; select the owning property instead.`
        )
    }

    // Function-based unit tests (`functiontests` / `localfunctions`, including via `feval` / `str2func`)
    if (target.kind === 'public_function') {
        const entry = fileInfoIndex.getEntry(target.defUri)
        if (entry?.status === 'ok' && entry.codeInfo != null) {
            const sourceIndex = getSourceIndexForGuard(fileInfoIndex, input.documentManager, target.defUri)
            const testKind = inspectFunctionBasedTestFile(entry.codeInfo, sourceIndex)
            if (testKind === 'confirmed') {
                return block(
                    'unsupported',
                    'function_based_unit_test',
                    `Function "${target.qualifiedName}" is a MATLAB function-based test file using functiontests/localfunctions.`
                )
            }
            if (testKind === 'unresolved') {
                return block(
                    'partial',
                    'unresolved_function_test_dispatch',
                    `Function "${target.qualifiedName}" contains dynamic dispatch that could invoke functiontests/localfunctions.`
                )
            }
        }
        return { blocked: false }
    }

    if (target.kind === 'local_file') {
        const entry = fileInfoIndex.getEntry(targetUri)
        if (
            (target.localSubtype === 'local_function' || target.localSubtype === 'nested_function') &&
            entry?.status === 'ok' &&
            entry.codeInfo != null
        ) {
            const sourceIndex = getSourceIndexForGuard(fileInfoIndex, input.documentManager, targetUri)
            const testKind = inspectFunctionBasedTestFile(entry.codeInfo, sourceIndex)
            if (testKind === 'confirmed') {
                if (operation === 'rename' && newName != null && MATLAB_FUNCTION_TEST_HOOK_NAMES.has(newName)) {
                    return block(
                        'unsupported',
                        'function_based_unit_test_hook',
                        `Target name "${newName}" conflicts with a MATLAB function-based unit-test fixture hook.`
                    )
                }
                return block(
                    'unsupported',
                    'function_based_unit_test',
                    `Local function "${target.symbolName ?? '<unknown>'}" belongs to a MATLAB function-based test file using functiontests/localfunctions.`
                )
            }
            if (testKind === 'unresolved') {
                return block(
                    'partial',
                    'unresolved_function_test_dispatch',
                    `File containing local function "${target.symbolName ?? '<unknown>'}" uses dynamic dispatch that could invoke functiontests/localfunctions.`
                )
            }
        }
        return { blocked: false }
    }

    if (target.kind === 'class') {
        return evaluateClassGuards(
            operation,
            target.canonicalDefKey,
            target.selectedDeclarationKind,
            hierarchy
        )
    }

    if (target.kind === 'static_method' || target.kind === 'private_static_method') {
        return evaluateMethodGuards(
            operation,
            target.canonicalClassDefKey,
            target.memberName,
            newName,
            hierarchy
        )
    }

    if (target.kind === 'local_class') {
        if (target.memberKind === 'method') {
            return evaluateMethodGuards(
                operation,
                target.canonicalClassDefKey,
                target.memberName,
                newName,
                hierarchy
            )
        }
        return evaluatePropertyGuards(
            operation,
            target.canonicalClassDefKey,
            target.memberName,
            newName,
            hierarchy
        )
    }

    return { blocked: false }
}
