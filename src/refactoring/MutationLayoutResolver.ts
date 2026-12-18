// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    PrototypeDeclarationInfo,
    ScopedNamedRange
} from '../indexing/FileInfoIndex'
import { ClassHierarchyIndex, getWorkspaceMethodAttributes } from '../indexing/ClassHierarchyIndex'
import { isStaticMethodTarget, TargetDescriptor } from '../indexing/CrossFileReferenceEngine'
import {
    classifyPropertyAttributes,
    findPropertyAccessors,
    getScopeUri,
    PropertyAccessor,
    PropertyBlockAttributes,
    SourceIndex
} from '../indexing/MatlabSourceRecovery'
import {
    canonicalFileKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'

export interface MutationLayoutFailure {
    readonly ok: false
    readonly status: 'partial' | 'unsupported'
    readonly reason: string
}

export interface StandaloneFunctionLayout {
    readonly ok: true
    readonly defUri: string
    readonly entry: Readonly<FileIndexEntry>
    readonly codeInfo: MatlabCodeInfo
    readonly defFsPath: string | null
}

export interface ClassLayout {
    readonly ok: true
    readonly defUri: string
    readonly entry: Readonly<FileIndexEntry>
    readonly codeInfo: MatlabCodeInfo
    readonly classInfo: MatlabClassInfo
    readonly classdefInfo: MatlabClassdefInfo
    readonly defFsPath: string | null
    readonly parentFolder: string | null
    readonly isClassFolder: boolean
}

export interface PropertyLayout {
    readonly ok: true
    readonly classEntry: Readonly<FileIndexEntry>
    readonly classCodeInfo: MatlabCodeInfo
    readonly classInfo: MatlabClassInfo
    readonly classdefInfo: MatlabClassdefInfo
    readonly classDefUri: string
    readonly sourceIndex: SourceIndex
    readonly prop: ScopedNamedRange
    readonly propAttrs: PropertyBlockAttributes
    readonly accessors: readonly PropertyAccessor[]
}

interface ClassMethodLayoutBase {
    readonly ok: true
    readonly classEntry: Readonly<FileIndexEntry>
    readonly classCodeInfo: MatlabCodeInfo
    readonly classInfo: MatlabClassInfo
    readonly classdefInfo: MatlabClassdefInfo
    readonly classDefUri: string
    readonly className: string
    readonly methodInfo: MatlabFunctionInfo
    readonly methodScope: MatlabFunctionScopeInfo
    readonly methodUri: string
}

export interface InlineMethodLayout extends ClassMethodLayoutBase {
    readonly kind: 'inline'
}

export interface ExternalMethodLayout extends ClassMethodLayoutBase {
    readonly kind: 'external'
    readonly prototypeDeclaration: PrototypeDeclarationInfo
}

export type MethodLayout = InlineMethodLayout | ExternalMethodLayout

type StandaloneFunctionTarget = Extract<TargetDescriptor, { kind: 'public_function' }>
type ClassTarget = Extract<TargetDescriptor, { kind: 'class' }>
type PropertyTarget = Extract<TargetDescriptor, { kind: 'local_class' }>
type MethodTarget = Extract<TargetDescriptor, { kind: 'local_class' | 'static_method' | 'private_static_method' }>

/** Resolves physical layout facts for one mutation analysis attempt. */
export default class MutationLayoutResolver {
    constructor (
        private readonly fileInfoIndex: FileInfoIndex,
        private readonly documentManager: TextDocuments<TextDocument>,
        private readonly hierarchy?: ClassHierarchyIndex
    ) {}

    resolveStandaloneFunction (target: StandaloneFunctionTarget): StandaloneFunctionLayout | MutationLayoutFailure {
        const defUri = toCanonicalFileUri(target.defUri)
        const entry = this.fileInfoIndex.getEntry(defUri)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            return { ok: false, status: 'partial', reason: `Primary function file is not indexed: ${defUri}` }
        }
        if (codeInfo.globalScopeInfo.classScope != null || codeInfo.associatedClassInfo != null) {
            return { ok: false, status: 'unsupported', reason: 'Target file is a class or @Class member, not a standalone primary function.' }
        }
        const parentFolder = FileNameUtils.getParentFolderName(defUri)
        if (parentFolder?.startsWith('@') === true) {
            return { ok: false, status: 'unsupported', reason: 'Target file resides inside an @Class folder.' }
        }
        const fileBase = FileNameUtils.getFileBasenameWithoutExt(defUri)
        if (fileBase == null || fileBase !== target.name) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `Function name "${target.name}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
            }
        }
        return { ok: true, defUri, entry, codeInfo, defFsPath: tryGetNormalizedFsPath(defUri) }
    }

    resolveClass (target: ClassTarget, operation: 'rename' | 'safe_delete'): ClassLayout | MutationLayoutFailure {
        const defUri = toCanonicalFileUri(target.defUri)
        const entry = this.fileInfoIndex.getEntry(defUri)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        const classInfo = codeInfo?.globalScopeInfo.classScope
        const classdefInfo = classInfo?.classdefInfo
        if (entry == null || codeInfo == null || classInfo == null) {
            return { ok: false, status: 'partial', reason: `Class definition file is not indexed: ${defUri}` }
        }
        if (classdefInfo == null) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `Legacy non-classdef @Class folders are not supported for ${operation === 'rename' ? 'rename' : 'safe delete'}.`
            }
        }
        const fileBase = FileNameUtils.getFileBasenameWithoutExt(defUri)
        if (fileBase == null || fileBase !== target.name) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `Class name "${target.name}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
            }
        }
        const parentFolder = FileNameUtils.getParentFolderName(defUri)
        const isClassFolder = codeInfo.classDefFolder != null || parentFolder?.startsWith('@') === true
        const defFsPath = tryGetNormalizedFsPath(defUri)
        return {
            ok: true,
            defUri,
            entry,
            codeInfo,
            classInfo,
            classdefInfo,
            defFsPath,
            parentFolder,
            isClassFolder
        }
    }

    resolveProperty (target: PropertyTarget, operation: 'rename' | 'safe_delete'): PropertyLayout | MutationLayoutFailure {
        const classEntry = this.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
        const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
        const classInfo = classCodeInfo?.globalScopeInfo.classScope
        const classdefInfo = classInfo?.classdefInfo
        const sourceIndex = SourceIndex.forOpenDocumentEntry(classEntry, this.documentManager)
        if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null || sourceIndex == null) {
            return { ok: false, status: 'partial', reason: 'Owning classdef source is unavailable.' }
        }
        const prop = classInfo.properties.get(target.memberName)
        if (prop == null) {
            return { ok: false, status: 'unsupported', reason: `Property "${target.memberName}" was not found on classdef.` }
        }
        const propAttrs = classifyPropertyAttributes(sourceIndex, classdefInfo, prop)
        if (propAttrs.isStrictlyPrivateAccess !== true || propAttrs.isConstant !== false || propAttrs.isAbstract !== false) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `Only strictly private, non-Constant, non-Abstract inline properties can be safely ${operation === 'rename' ? 'renamed' : 'deleted'}.`
            }
        }
        return {
            ok: true,
            classEntry,
            classCodeInfo,
            classInfo,
            classdefInfo,
            classDefUri: toCanonicalFileUri(classEntry.uri),
            sourceIndex,
            prop,
            propAttrs,
            accessors: findPropertyAccessors(classInfo, target.memberName)
        }
    }

    resolveMethod (target: MethodTarget): MethodLayout | MutationLayoutFailure {
        const classEntry = this.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
        const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
        const classInfo = classCodeInfo?.globalScopeInfo.classScope
        const classdefInfo = classInfo?.classdefInfo
        if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null) {
            return { ok: false, status: 'partial', reason: 'Owning classdef file is not indexed.' }
        }

        const classDefUri = toCanonicalFileUri(classEntry.uri)
        const className = classdefInfo.declarationNameId.name
        const methodInfo = classInfo.functionScopes.get(target.memberName)
        const methodScope = methodInfo?.functionScopeInfo
        if (methodInfo == null || methodScope == null) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `Method "${target.memberName}" implementation was not found on class "${className}".`
            }
        }

        const methodUri = toCanonicalFileUri(getScopeUri(methodScope))
        if (methodUri.length === 0) {
            return { ok: false, status: 'partial', reason: `Could not resolve defining file URI for method "${target.memberName}".` }
        }
        const base = {
            ok: true as const,
            classEntry,
            classCodeInfo,
            classInfo,
            classdefInfo,
            classDefUri,
            className,
            methodInfo,
            methodScope,
            methodUri
        }
        if (canonicalFileKey(methodUri) === canonicalFileKey(classDefUri)) {
            return { ...base, kind: 'inline' }
        }

        const prototypeDeclaration = methodInfo.prototypeDeclaration
        if (prototypeDeclaration == null) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `External @Class method "${target.memberName}" has no prototype declaration in ${className}.m (default-public instance method).`
            }
        }
        const classNode = this.hierarchy?.getWorkspaceClass(target.canonicalClassDefKey)
        if (classNode == null) {
            return {
                ok: false,
                status: 'partial',
                reason: `Could not verify authoritative method attributes for external method "${className}.${target.memberName}".`
            }
        }
        const methodAttrs = getWorkspaceMethodAttributes(classNode, methodInfo)
        if (methodAttrs.isStatic === 'unknown' || methodAttrs.isStrictlyPrivateAccess === 'unknown') {
            return {
                ok: false,
                status: 'partial',
                reason: `External @Class method "${className}.${target.memberName}" has undetermined Static/Access attributes.`
            }
        }
        if (isStaticMethodTarget(target) && !methodAttrs.isStatic) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `External @Class method "${className}.${target.memberName}" is not authoritatively Static.`
            }
        }
        if (target.kind === 'local_class' && !methodAttrs.isStrictlyPrivateAccess) {
            return {
                ok: false,
                status: 'unsupported',
                reason: `External @Class method "${className}.${target.memberName}" is not strictly private.`
            }
        }
        return { ...base, kind: 'external', prototypeDeclaration }
    }
}
