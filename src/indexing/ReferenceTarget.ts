// Copyright 2026 The MathWorks, Inc.

import type { Location } from 'vscode-languageserver'
import type { MatlabCodeInfo } from './FileInfoIndex'
import { dirnameNormalizedPath, toCanonicalFileUri, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import type { ReferenceSymbolScope, UnresolvedCandidateInfo } from './ReferenceSearchTypes'

export type SelectedDeclarationKind =
    | 'classdef'
    | 'constructor'
    | 'prototype'
    | 'external_method'
    | 'inline_method'
    | 'property'
    | 'property_accessor'
    | 'primary_function'
    | 'local_function'
    | 'nested_function'
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'global_var'
    | 'script_var'
    | 'enum_member'
    | 'lambda_param'
    | 'usage'

export type LocalFileTargetSubtype =
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'local_function'
    | 'nested_function'

export interface TestMethodTargetDescriptor {
    readonly kind: 'test_method'
    readonly symbolScope: 'workspace'
    readonly selectedDeclarationKind: SelectedDeclarationKind
    readonly canonicalDefKey: string
    readonly classDefUri: string
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
    readonly name: string
    readonly declarations: Location[]
}

export type TargetDescriptor =
    | {
        readonly kind: 'none'
    }
    | TestMethodTargetDescriptor
    | {
        readonly kind: 'local_file'
        readonly symbolScope: 'file'
        readonly localSubtype: LocalFileTargetSubtype
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly symbolName?: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
        readonly unresolvedLocalCandidates?: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly kind: 'local_class'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefFolder?: string
        readonly memberName: string
        readonly memberKind: 'method' | 'property'
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'private_static_method'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly classDefFolder?: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'unsupported'
        readonly symbolScope: ReferenceSymbolScope
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly reason: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'public_function'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'class'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'static_method'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }

export type WorkspaceTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'public_function' | 'class' | 'static_method' }
>

export type StaticMethodTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'static_method' | 'private_static_method' }
>

export function isStaticMethodTarget (target: TargetDescriptor): target is StaticMethodTargetDescriptor {
    return target.kind === 'static_method' || target.kind === 'private_static_method'
}

export function deriveClassDefFolder (classdefCodeInfo: MatlabCodeInfo): string | undefined {
    if (classdefCodeInfo.classDefFolder != null && classdefCodeInfo.classDefFolder.length > 0) {
        return classdefCodeInfo.classDefFolder
    }
    const fsPath = tryGetNormalizedFsPath(classdefCodeInfo.uri)
    if (fsPath != null) {
        const parentDir = dirnameNormalizedPath(fsPath)
        const baseName = parentDir.split(/[\\/]/).pop() ?? ''
        if (/^@[a-zA-Z]\w*$/.test(baseName)) {
            return toCanonicalFileUri(parentDir)
        }
    }
    return undefined
}
