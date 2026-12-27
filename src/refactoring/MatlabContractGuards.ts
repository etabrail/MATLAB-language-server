// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, { MatlabCodeInfo } from '../indexing/FileInfoIndex'
import {
    ClassHierarchyIndex,
    evaluateMethodOverrideLegality,
    ExternalMethodMetadata,
    ExternalPropertyMetadata,
    getWorkspaceMethodAttributes,
    WorkspaceClassNode
} from '../indexing/ClassHierarchyIndex'
import { SourceIndex } from '../indexing/MatlabSourceRecovery'
import {
    collectTransitiveAncestors,
    findFrameworkTestBaseClass,
    FunctionBasedTestDetection,
    getUnresolvedSuperclassesOnAncestors,
    inspectFunctionBasedTestFile,
    MATLAB_FUNCTION_TEST_HOOK_NAMES,
    MATLAB_TEST_BASE_CLASSES
} from '../indexing/MatlabTestSemantics'
import { isStaticMethodTarget, TargetDescriptor } from '../indexing/CrossFileReferenceEngine'

export {
    FunctionBasedTestDetection,
    inspectFunctionBasedTestFile,
    MATLAB_FUNCTION_TEST_HOOK_NAMES,
    MATLAB_TEST_BASE_CLASSES
}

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
    | 'external_restricts_subclassing'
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

/**
 * Detects whether a MATLAB `.m` file participates in function-based unit tests.
 */
export function isFunctionBasedTestFile (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): boolean {
    return inspectFunctionBasedTestFile(codeInfo, sourceIndex) !== 'no'
}

function isTestClass (hierarchy: ClassHierarchyIndex, classKey: string): string | null {
    return findFrameworkTestBaseClass(hierarchy, classKey)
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
    newName: string | undefined,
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
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].cause})`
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

    if (operation === 'rename' && newName != null) {
        for (const edge of hierarchy.getDirectParentEdges(classKey)) {
            const extAnc = ancestors.externalAncestors.find(a => a.canonicalKey === edge.parentKey)
            if (extAnc?.metadata?.restrictsSubclassing === true) {
                return block(
                    'unsupported',
                    'external_restricts_subclassing',
                    `Renaming class "${classNode.qualifiedName}" to "${newName}" is blocked because external superclass "${extAnc.qualifiedName}" restricts AllowedSubclasses.`
                )
            }
        }
        // Renaming a class changes its constructor name; verify `newName` does not collide with
        // any non-strictly-private inherited member on workspace or external superclasses.
        for (const wsAnc of ancestors.workspaceAncestors) {
            const ancMethod = wsAnc.classInfo.functionScopes.get(newName)
            if (ancMethod != null && !ancMethod.isConstructor) {
                const ancAttrs = getWorkspaceMethodAttributes(wsAnc, ancMethod)
                if (ancAttrs.isStrictlyPrivateAccess === 'unknown') {
                    return block(
                        'partial',
                        'unknown_superclass_method_attributes',
                        `Superclass "${wsAnc.qualifiedName}.${newName}" has undetermined method access attributes.`
                    )
                }
                if (!ancAttrs.isStrictlyPrivateAccess) {
                    return block(
                        'unsupported',
                        'superclass_member_collision',
                        `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with superclass method "${wsAnc.qualifiedName}.${newName}".`
                    )
                }
            }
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
                        `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with superclass property "${wsAnc.qualifiedName}.${newName}".`
                    )
                }
            }
            if (wsAnc.events.some(e => e.name === newName) || wsAnc.classInfo.enumerations.has(newName)) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with superclass member "${wsAnc.qualifiedName}.${newName}".`
                )
            }
        }
        for (const extAnc of ancestors.externalAncestors) {
            const meta = extAnc.metadata
            if (meta == null) {
                continue
            }
            const extLeaf = extAnc.qualifiedName.split('.').pop()
            const extMethod = meta.methods?.find(m => m.name === newName && m.name !== extLeaf)
            if (extMethod != null && extMethod.access !== 'private') {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with external superclass method "${extAnc.qualifiedName}.${newName}".`
                )
            }
            const extProp = meta.properties?.find(p => p.name === newName)
            if (extProp != null && (extProp.getAccess !== 'private' || extProp.setAccess !== 'private')) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with external superclass property "${extAnc.qualifiedName}.${newName}".`
                )
            }
            if (meta.events?.includes(newName) === true || meta.enumerations?.includes(newName) === true) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Renaming class "${classNode.qualifiedName}" to "${newName}" causes its constructor to collide with external superclass member "${extAnc.qualifiedName}.${newName}".`
                )
            }
        }
    }

    if (operation === 'delete') {
        // Test runners find subclasses of matlab.unittest/perftest/uitest.TestCase by their base class, so they are in use without a reference.
        const testBase = isTestClass(hierarchy, classKey)
        if (testBase != null) {
            return block(
                'unsupported',
                'class_based_unit_test_class',
                `Class "${classNode.qualifiedName}" inherits from "${testBase}" and is discovered dynamically by MATLAB unit-test runners.`
            )
        }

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
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].cause})`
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
            if (meta.events?.includes(checkName) === true || meta.enumerations?.includes(checkName) === true) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Method "${checkName}" collides with external base-class member "${extAnc.qualifiedName}.${checkName}".`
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
                    subNode.name === newName ||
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
                const subAncUnresolved = getUnresolvedSuperclassesOnAncestors(hierarchy, subNode.canonicalKey, subAncestors.ancestorKeys)
                if (subAncUnresolved.length > 0) {
                    return block(
                        'partial',
                        'unresolved_superclass',
                        `Subclass "${subNode.qualifiedName}" has unresolved superclasses (${subAncUnresolved.join(', ')}) in its multiple-inheritance hierarchy.`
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
                        sibMeta.abstractProperties.includes(newName) ||
                        sibMeta.events?.includes(newName) === true ||
                        sibMeta.enumerations?.includes(newName) === true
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
        const detail = ancUnresolved[0] ?? `${depUnresolved[0].subclassName} < ${depUnresolved[0].superclassName} (${depUnresolved[0].cause})`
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
            if (meta.events?.includes(checkName) === true || meta.enumerations?.includes(checkName) === true) {
                return block(
                    'unsupported',
                    'superclass_member_collision',
                    `Property "${checkName}" collides with external base-class member "${extAnc.qualifiedName}.${checkName}".`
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
                subNode.name === newName ||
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
            const subAncUnresolved = getUnresolvedSuperclassesOnAncestors(hierarchy, subNode.canonicalKey, subAncestors.ancestorKeys)
            if (subAncUnresolved.length > 0) {
                return block(
                    'partial',
                    'unresolved_superclass',
                    `Subclass "${subNode.qualifiedName}" has unresolved superclasses (${subAncUnresolved.join(', ')}) in its multiple-inheritance hierarchy.`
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
                    sibMeta.abstractProperties.includes(newName) ||
                    sibMeta.events?.includes(newName) === true ||
                    sibMeta.enumerations?.includes(newName) === true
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

    if (target.kind === 'test_method') {
        return block(
            'unsupported',
            'class_based_unit_test_method',
            `Method "${target.qualifiedClassName}.${target.name}" has MATLAB test attribute "Test" and is invoked dynamically by the test framework.`
        )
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
            const sourceIndex = SourceIndex.forOpenDocumentUri(target.defUri, fileInfoIndex, input.documentManager)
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
            const sourceIndex = SourceIndex.forOpenDocumentUri(targetUri, fileInfoIndex, input.documentManager)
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
            newName,
            hierarchy
        )
    }

    if (isStaticMethodTarget(target)) {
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
