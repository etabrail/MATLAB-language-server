// Copyright 2026 The MathWorks, Inc.

import type { Position, Range, TextDocuments } from 'vscode-languageserver'
import type { TextDocument } from 'vscode-languageserver-textdocument'
import type FileInfoIndex from '../indexing/FileInfoIndex'
import type { ClassHierarchyIndex } from '../indexing/ClassHierarchyIndex'
import type { TargetDescriptor } from '../indexing/ReferenceTarget'
import type { RenameEditSet } from './RenameEditSet'
import type { RenameEnvironmentInfo, RenameEnvironmentProvider } from './MatlabRenameEnvironmentService'

export type RenameSiteConflictCause =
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

export interface RenameValidationInput<T extends TargetDescriptor = TargetDescriptor> {
    readonly target: T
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
