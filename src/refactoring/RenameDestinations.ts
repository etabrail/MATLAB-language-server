// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { Location, Range } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo } from '../indexing/FileInfoIndex'
import { getConcreteMethodDeclarationLocation, WorkspaceClassNode } from '../indexing/ClassHierarchyIndex'
import { deriveClassDefFolder } from '../indexing/ReferenceTarget'
import {
    extractAccessorPropertySuffixRange,
    findPropertyAccessors,
    SourceIndex
} from '../indexing/MatlabSourceRecovery'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import type { ExpectedAbsentRenamePath, RenameValidationInput, RenameValidationOutcome } from './RenameValidation'
import { isMissingFsError, isCaseOnlyFsRename, collectShadowingEntries } from './RenamePaths'
import { ResourceConflictFinding, RenameConflicts } from './RenameConflicts'

function checkDefiningFile (input: RenameValidationInput, conflicts: RenameConflicts): void {
    const { target, oldName, newName, fileInfoIndex } = input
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
                conflicts.binding(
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
            conflicts.binding(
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

async function checkMoves (
    input: RenameValidationInput,
    conflicts: RenameConflicts
): Promise<Extract<RenameValidationOutcome, { ok: false }> | null> {
    const { target, newName, plannedRenames } = input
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
        conflicts.recordMove(destConflict, siblingConflicts)
    }

    return null
}

export async function validateRenameDestinations (input: RenameValidationInput): Promise<RenameValidationOutcome> {
    const { target, targetUri, oldName, newName, plannedRenames, fileInfoIndex, documentManager, hierarchy } = input
    const conflicts = new RenameConflicts()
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
                    conflicts.binding(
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
                        conflicts.binding(
                            'property',
                            classDefUri,
                            existingProp.range,
                            `Renaming class "${oldName}" to "${newName}" collides with existing property "${className ?? ''}.${newName}".`
                        )
                    } else if (wsClassNode != null && existingEvent != null) {
                        conflicts.binding(
                            'event',
                            wsClassNode.defUri,
                            existingEvent.range,
                            `Renaming class "${oldName}" to "${newName}" collides with existing event "${className ?? ''}.${newName}".`
                        )
                    } else if (existingEnum != null) {
                        conflicts.binding(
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
                    conflicts.binding(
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
                        conflicts.binding(
                            'method',
                            methodLocation.uri,
                            methodLocation.range,
                            `Class "${className ?? ''}" already declares a method named "${newName}".`
                        )
                    }
                    const existingProp = classInfo.properties.get(newName)
                    if (existingProp != null) {
                        conflicts.binding(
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
                                conflicts.binding(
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
                        conflicts.binding(
                            'event',
                            wsClassNode.defUri,
                            existingEvent.range,
                            `Class "${className ?? ''}" already declares an event named "${newName}".`
                        )
                    }
                    const existingEnum = classInfo.enumerations.get(newName)
                    if (existingEnum != null) {
                        conflicts.binding(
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
            !conflicts.hasSymbolConflicts &&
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
                    conflicts.recordMove(null, siblingConflicts)
                } else {
                    try {
                        await fs.lstat(candidateFsPath)
                        conflicts.recordMove({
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

    checkDefiningFile(input, conflicts)
    const failure = await checkMoves(input, conflicts)
    return failure ?? conflicts.result(expectedAbsentPath)
}
