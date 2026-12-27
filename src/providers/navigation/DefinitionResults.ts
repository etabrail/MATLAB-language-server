// Copyright 2026 The MathWorks, Inc.

import { Location, Position } from 'vscode-languageserver'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    TrackedFileInfoView
} from '../../indexing/FileInfoIndex'
import { AmbiguityCode, normalizeAmbiguityCodes } from './MatlabNavigationProtocol'
import type DocumentIndexer from '../../indexing/DocumentIndexer'
import type Indexer from '../../indexing/Indexer'
import type WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import type { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import { getScopeUri, ScopedVisitContext, SourceIndex } from '../../indexing/MatlabSourceRecovery'
import { ExternalTarget } from './ExternalTarget'
import { ResolvedClassHandle, StaticReceiverCandidateInfo } from '../../indexing/StaticReceiverTypeResolver'
import type MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import type PathSynchronizer from '../../lifecycle/PathSynchronizer'
import type PathResolver from './PathResolver'
import { canonicalFileKey, toCanonicalFileUri } from '../../utils/CanonicalUriUtils'

export type DefinitionStatus = 'resolved' | 'external' | 'ambiguous' | 'unsupported' | 'not_found'

export type DefinitionUnsupportedCause = 'unverified_target'

export type DefinitionCandidateInfo = StaticReceiverCandidateInfo

interface DefinitionOutcomeBase {
    readonly locations: Location[]
    readonly locationBranchRanks?: readonly number[]
    readonly reason?: string
    readonly unsupportedCause?: DefinitionUnsupportedCause
    readonly externalTarget?: ExternalTarget
    readonly candidates?: DefinitionCandidateInfo[]
}

export type DefinitionWithStatusResult =
    | (DefinitionOutcomeBase & { readonly status: 'resolved' })
    | (DefinitionOutcomeBase & { readonly status: 'external' })
    | (Omit<DefinitionOutcomeBase, 'reason'> & {
        readonly status: 'ambiguous'
        readonly ambiguityCodes: readonly AmbiguityCode[]
        readonly candidates: DefinitionCandidateInfo[]
        readonly reason?: never
    })
    | (DefinitionOutcomeBase & { readonly status: 'unsupported' })
    | (DefinitionOutcomeBase & { readonly status: 'not_found' })

export interface DefinitionDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly indexer: Indexer
    readonly documentIndexer: DocumentIndexer
    readonly pathResolver: PathResolver
    readonly workspaceIndexer?: WorkspaceIndexer
    readonly pathSynchronizer?: PathSynchronizer
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
}

export interface PrepareDefinitionSessionOptions {
    readonly trackedView?: TrackedFileInfoView
    readonly skipInitialTargetPreparation?: boolean
    readonly preSyncedClassFolders?: readonly string[]
    readonly skipBuiltinFallback?: boolean
}

export interface DefinitionSnapshot {
    readonly canonicalUri: string
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex | null
    readonly pathEpoch: number
    readonly isUriInWorkspace: (uri: string) => boolean
    readonly ownedScopes: readonly ScopedVisitContext[]
    readonly ensureFileIndexed: (uri: string) => Promise<Readonly<FileIndexEntry> | undefined>
    readonly checkBuiltins: (names: readonly string[]) => Promise<ReadonlySet<string>>
}

export interface PreparedDefinitionSession extends DefinitionSnapshot {
    readonly resolveAtPosition: (position: Position) => Promise<DefinitionWithStatusResult>
    readonly resolveNameInScope: (
        dottedName: string,
        scopePosition: Position,
        options?: { isFunctionHandle?: boolean }
    ) => Promise<DefinitionWithStatusResult>
    readonly resolveReceiverClassAtScope: (
        varName: string,
        scopePosition: Position
    ) => Promise<ResolvedClassHandle>
}

export function ambiguousDefinition (
    ambiguityCodes: readonly AmbiguityCode[],
    candidates: DefinitionCandidateInfo[] = []
): DefinitionWithStatusResult {
    return {
        locations: [],
        status: 'ambiguous',
        ambiguityCodes: normalizeAmbiguityCodes(ambiguityCodes),
        candidates
    }
}

export function deduplicateLocations (locations: readonly Location[]): Location[] {
    const seen = new Set<string>()
    const result: Location[] = []
    for (const loc of locations) {
        const canonical = Location.create(toCanonicalFileUri(loc.uri), loc.range)
        const key = `${canonicalFileKey(canonical.uri)}|${canonical.range.start.line}:${canonical.range.start.character}-${canonical.range.end.line}:${canonical.range.end.character}`
        if (!seen.has(key)) {
            seen.add(key)
            result.push(canonical)
        }
    }
    return result
}

export function getPreferredMethodLocation (methodInfo: MatlabFunctionInfo): Location | null {
    // Prefer concrete implementation (@Class/method.m or inline) over prototype declaration
    if (methodInfo.functionScopeInfo != null) {
        return Location.create(
            toCanonicalFileUri(getScopeUri(methodInfo.functionScopeInfo)),
            methodInfo.functionScopeInfo.declarationNameId.range
        )
    }
    if (methodInfo.prototypeDeclaration != null) {
        return Location.create(
            toCanonicalFileUri(methodInfo.prototypeDeclaration.uri),
            methodInfo.prototypeDeclaration.declarationNameId.range
        )
    }
    return null
}

export function getClassdefDeclarationLocation (classdefInfo: MatlabClassdefInfo): Location {
    return Location.create(
        toCanonicalFileUri(classdefInfo.parentScope.codeInfo.uri),
        classdefInfo.declarationNameId.range
    )
}
