// Copyright 2026 The MathWorks, Inc.

import type { Location, Range, TextDocuments } from 'vscode-languageserver'
import type FileInfoIndex from './FileInfoIndex'
import type { TrackedFileInfoView } from './FileInfoIndex'
import type DocumentIndexer from './DocumentIndexer'
import type { WorkspaceIndexState } from './WorkspaceIndexer'
import type PackagedCodeReader from './PackagedCode'
import type PathSynchronizer from '../lifecycle/PathSynchronizer'
import type { Settings } from '../lifecycle/ConfigurationManager'
import type { ClassHierarchyIndex, ExternalClassMetadataProvider } from './ClassHierarchyIndex'
import type { TextDocument } from 'vscode-languageserver-textdocument'
import type WorkspaceIndexer from './WorkspaceIndexer'
import type Indexer from './Indexer'
import type PathResolver from '../providers/navigation/PathResolver'
import type { ReferenceFileCache, ReferenceWorkspace } from './ReferenceFiles'
import type { RequestType } from './SymbolSearchService'

export type ReferenceCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type ReferenceSymbolScope = 'file' | 'class' | 'workspace'

export type ReferenceCandidateCause =
    | 'conditional_import'
    | 'dynamic_dispatch'
    | 'inheritance'
    | 'unverified_reference'
    | 'ambiguous_reference'
    | 'script_argument_uncertain'
    | 'script_target_unresolved'
    | 'script_effects_unverified'
    | 'script_variable_conflict'
    | 'caller_variable_conflict'
    | 'script_scope_uncertain'

export interface ReferenceCandidateDiagnostic {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly causeCode: ReferenceCandidateCause
}

export interface UnresolvedCandidateInfo extends ReferenceCandidateDiagnostic {
    readonly reason: string
}

export interface ReferencesWithStatusResult {
    readonly locations: Location[]
    readonly status: ReferenceCompletenessStatus
    readonly reason?: string
    readonly failedFiles?: string[]
    readonly skippedFiles?: string[]
    readonly unresolvedCandidates?: UnresolvedCandidateInfo[]
    readonly symbolScope: ReferenceSymbolScope
}

export interface TargetResolutionDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathResolver: PathResolver
    readonly indexer: Indexer
    readonly requestType: RequestType
    /** Use the committed read view when resolving a target in a navigation session. */
    readonly trackedView?: TrackedFileInfoView
}

export interface CrossFileReferencesDependencies extends TargetResolutionDependencies {
    readonly documentIndexer: DocumentIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly classHierarchyIndex?: ClassHierarchyIndex
    /** File analyses shared only by searches in the same tracked traversal. */
    readonly referenceWorkspace?: ReferenceWorkspace
    readonly referenceFileCache?: ReferenceFileCache
    readonly activePathDirs?: readonly string[]
    readonly matlabCwd?: string | null
    readonly workspaceIndexTimeoutMs?: number
}

export interface SingleReferenceAttemptOptions {
    readonly includeContentHashes: boolean
    /** A settled workspace captured after flushing open documents in this attempt. */
    readonly preparedWorkspace?: WorkspaceIndexState
    /** Optional pre-resolved configuration for multi-hop callers sharing one attempt. */
    readonly preparedConfig?: Settings
    /** Optional pre-synchronized MATLAB path epoch for multi-hop callers sharing one attempt. */
    readonly preparedPathEpoch?: number
    /** Extends the search of the workspace to the code of apps and live scripts. */
    readonly packagedCode?: Pick<PackagedCodeReader, 'findMentions'>
}

export interface ReferenceCoverage {
    readonly status: 'complete' | 'partial'
    readonly symbolScope: ReferenceSymbolScope
    readonly failedFiles?: readonly string[]
    readonly skippedFiles?: readonly string[]
    readonly unresolvedCandidates?: readonly UnresolvedCandidateInfo[]
    readonly discoveryError?: string
}
