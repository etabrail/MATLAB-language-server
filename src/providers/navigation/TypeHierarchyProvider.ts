// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    Position,
    ResponseError,
    SymbolKind,
    TextDocuments,
    TypeHierarchyItem,
    TypeHierarchyPrepareParams,
    TypeHierarchySubtypesParams,
    TypeHierarchySupertypesParams
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadataProvider,
    WorkspaceClassNode
} from '../../indexing/ClassHierarchyIndex'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import FileInfoIndex, { MatlabCodeInfo } from '../../indexing/FileInfoIndex'
import {
    ActiveImportsSnapshot,
    collectOwnedScopes,
    findOpenDocumentByUri,
    readDottedIdentifierAt,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { resolveClassByName } from '../../indexing/StaticReceiverTypeResolver'
import {
    captureWorkspaceAnalysisSnapshot,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs, Settings } from '../../lifecycle/ConfigurationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, isPathWithinFolder, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../utils/CanonicalUriUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import PathResolver from './PathResolver'

const MAX_SNAPSHOT_ATTEMPTS = 2

interface TypeHierarchyItemData {
    readonly canonicalKey: string
    readonly qualifiedName: string
}

export interface TypeHierarchyProviderDependencies {
    readonly matlabLifecycleManager: Pick<MatlabLifecycleManager, 'getMatlabConnection'>
    readonly fileInfoIndex: FileInfoIndex
    readonly documentIndexer: Pick<DocumentIndexer, 'ensureDocumentIndexIsUpdated' | 'ensureAllOpenDocumentsIndexed'>
    readonly pathResolver: PathResolver
    readonly workspaceIndexer: Pick<
    WorkspaceIndexer,
    'ensureWorkspaceIndexed' | 'getStatus' | 'getMutationEpoch' | 'getWorkspaceFolderUris' | 'isUriEligibleForWorkspace'
    >
    readonly pathSynchronizer: Pick<PathSynchronizer, 'ensurePathReady' | 'getPathEpoch'>
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly renameEnvProvider?: Pick<RenameEnvironmentProvider, 'getEnvironmentInfo'>
    readonly workspaceIndexTimeoutMs?: number
}

function isIdentPart (ch: string | undefined): boolean {
    return ch != null && /[A-Za-z0-9_]/.test(ch)
}

function extractDottedNameCoveringPosition (sourceIndex: SourceIndex, position: Position): string | null {
    const text = sourceIndex.text
    let offset = sourceIndex.positionToOffset(position)
    if (offset >= text.length || (!isIdentPart(text[offset]) && text[offset] !== '.')) {
        if (offset > 0 && isIdentPart(text[offset - 1])) {
            offset -= 1
        } else {
            return null
        }
    }
    // Walk left across dotted identifier segments (`pkg.sub.MyClass`)
    let start = offset
    while (start > 0) {
        if (isIdentPart(text[start - 1])) {
            start -= 1
            continue
        }
        if (text[start - 1] === '.' && start >= 2 && isIdentPart(text[start - 2])) {
            start -= 1
            continue
        }
        break
    }
    const dotted = readDottedIdentifierAt(sourceIndex, start, { mode: 'prefix' })
    return dotted?.qualifiedName ?? null
}

function makeTypeHierarchyItem (node: WorkspaceClassNode): TypeHierarchyItem {
    const data: TypeHierarchyItemData = {
        canonicalKey: node.canonicalKey,
        qualifiedName: node.qualifiedName
    }
    return {
        name: node.name,
        ...(node.qualifiedName !== node.name ? { detail: node.qualifiedName } : {}),
        kind: SymbolKind.Class,
        uri: node.defUri,
        range: node.classdefInfo.range,
        selectionRange: node.classdefInfo.declarationNameId.range,
        data
    }
}

function extractClassKeyFromItem (item: TypeHierarchyItem): string | null {
    const rawData = item.data as Partial<TypeHierarchyItemData> | null | undefined
    if (rawData != null && typeof rawData.canonicalKey === 'string' && rawData.canonicalKey.length > 0) {
        return rawData.canonicalKey
    }
    if (typeof item.uri === 'string' && item.uri.length > 0) {
        return canonicalFileKey(toCanonicalFileUri(item.uri))
    }
    return null
}

function resolveEnclosingScopeImports (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    position: Position,
    inheritNestedImports: boolean
): ActiveImportsSnapshot | undefined {
    const scopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
    // Pick the innermost scope containing `position` (scopes[0] is global)
    let best = scopes[0]
    for (let i = 1; i < scopes.length; i++) {
        const sc = scopes[i]
        if ('range' in sc.scope && isPositionWithinRange(position, sc.scope.range)) {
            best = sc
        }
    }
    return best?.importTable.getScopeImports()
}

class TypeHierarchyProvider {
    constructor (private readonly deps: TypeHierarchyProviderDependencies) {}

    async handlePrepareTypeHierarchy (
        params: TypeHierarchyPrepareParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<TypeHierarchyItem[] | null> {
        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            return null
        }

        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        const canonicalUri = toCanonicalFileUri(textDocument.uri)
        const targetKey = canonicalFileKey(canonicalUri)

        const flushed = await this.deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
        if (!flushed) {
            return null
        }

        return await this.runWithConsistentHierarchy(documentManager, async ({ hierarchy, pathEpoch, inheritNestedImports, isUriInWorkspace }) => {
            const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(targetKey)
            if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
                return null
            }

            const codeInfo = entry.codeInfo
            const sourceIndex = SourceIndex.forEntry(entry, documentManager)
            const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo

            // 1. Cursor directly on the classdef declaration identifier or `classdef` keyword on header line
            if (classdefInfo != null) {
                const onDeclName = isPositionWithinRange(params.position, classdefInfo.declarationNameId.range)
                const onClassdefKeyword =
                    params.position.line === classdefInfo.range.start.line &&
                    params.position.character >= classdefInfo.range.start.character &&
                    params.position.character <= classdefInfo.range.start.character + 'classdef'.length
                if (onDeclName || onClassdefKeyword) {
                    const clsNode = hierarchy.getWorkspaceClass(targetKey)
                    return clsNode != null ? [makeTypeHierarchyItem(clsNode)] : null
                }

                // 2. Cursor on a superclass reference in `classdef Foo < Base1 & pkg.Base2`
                for (const base of classdefInfo.baseClasses) {
                    if (isPositionWithinRange(params.position, base.range)) {
                        const imports = resolveEnclosingScopeImports(codeInfo, sourceIndex, params.position, inheritNestedImports)
                        const resolved = await resolveClassByName(base.name, canonicalUri, imports, {
                            fileInfoIndex: this.deps.fileInfoIndex,
                            pathResolver: this.deps.pathResolver,
                            documentManager,
                            externalMetadataProvider: this.deps.externalMetadataProvider,
                            pathEpoch,
                            isUriInWorkspace
                        })
                        if (resolved.kind === 'workspace_class') {
                            const clsNode = hierarchy.getWorkspaceClass(resolved.canonicalKey)
                            return clsNode != null ? [makeTypeHierarchyItem(clsNode)] : null
                        }
                        return null
                    }
                }
            }

            // 3. Cursor on a class reference, constructor call, meta-class (`?pkg.MyClass`), or `arguments` type
            if (sourceIndex == null) {
                return null
            }
            const dottedName = extractDottedNameCoveringPosition(sourceIndex, params.position)
            if (dottedName == null) {
                return null
            }
            const imports = resolveEnclosingScopeImports(codeInfo, sourceIndex, params.position, inheritNestedImports)
            const resolved = await resolveClassByName(dottedName, canonicalUri, imports, {
                fileInfoIndex: this.deps.fileInfoIndex,
                pathResolver: this.deps.pathResolver,
                documentManager,
                externalMetadataProvider: this.deps.externalMetadataProvider,
                pathEpoch,
                isUriInWorkspace
            })
            if (resolved.kind === 'workspace_class') {
                const clsNode = hierarchy.getWorkspaceClass(resolved.canonicalKey)
                return clsNode != null ? [makeTypeHierarchyItem(clsNode)] : null
            }
            return null
        })
    }

    async handleSupertypes (
        params: TypeHierarchySupertypesParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<TypeHierarchyItem[] | null> {
        const classKey = extractClassKeyFromItem(params.item)
        if (classKey == null) {
            return []
        }

        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        return await this.runWithConsistentHierarchy(documentManager, ({ hierarchy }) => {
            return hierarchy.getLegalDirectSuperclasses(classKey).map(makeTypeHierarchyItem)
        })
    }

    async handleSubtypes (
        params: TypeHierarchySubtypesParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<TypeHierarchyItem[] | null> {
        const classKey = extractClassKeyFromItem(params.item)
        if (classKey == null) {
            return []
        }

        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        return await this.runWithConsistentHierarchy(documentManager, ({ hierarchy }) => {
            return hierarchy.getLegalDirectSubclasses(classKey).map(makeTypeHierarchyItem)
        })
    }

    private async runWithConsistentHierarchy<T> (
        documentManager: TextDocuments<TextDocument>,
        execute: (ctx: {
            readonly hierarchy: ClassHierarchyIndex
            readonly pathEpoch: number
            readonly inheritNestedImports: boolean
            readonly isUriInWorkspace: (uri: string) => boolean
        }) => Promise<T> | T
    ): Promise<T | null> {
        const config: Settings = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return null
        }

        const envInfo = this.deps.renameEnvProvider != null
            ? await this.deps.renameEnvProvider.getEnvironmentInfo()
            : null
        const inheritNestedImports = envInfo != null ? envInfo.isR2019bOrLater : true
        const timeoutMs = resolveWorkspaceIndexTimeoutMs(this.deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)

        const snapshotDeps = {
            workspaceIndexer: this.deps.workspaceIndexer,
            pathSynchronizer: this.deps.pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            let wsState: WorkspaceIndexState
            try {
                wsState = await this.deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, msg)
            }

            if (wsState.state === 'failed') {
                throw new ResponseError(ErrorCodes.InternalError, wsState.error ?? 'Workspace indexing failed.')
            }
            if (wsState.state === 'idle') {
                return null
            }

            let pathEpoch: number
            try {
                pathEpoch = await this.deps.pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
            }

            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceState: wsState,
                pathEpoch
            })

            const eligible = collectEligibleWorkspaceKeys(wsState, config, {
                documentManager,
                fileInfoIndex: this.deps.fileInfoIndex,
                workspaceIndexer: this.deps.workspaceIndexer
            })

            const workspaceRoots = this.deps.workspaceIndexer.getWorkspaceFolderUris()
            const workspaceRootPaths = workspaceRoots
                .map(u => tryGetNormalizedFsPath(u))
                .filter((p): p is string => p != null)
            const isUriInWorkspace = (targetUri: string): boolean => {
                if (workspaceRootPaths.length === 0) {
                    return this.deps.fileInfoIndex.getEntry(targetUri) != null
                }
                const fsPath = tryGetNormalizedFsPath(targetUri)
                if (fsPath == null) {
                    return false
                }
                return workspaceRootPaths.some(root => isPathWithinFolder(fsPath, root))
            }

            const hierarchy = await buildClassHierarchyIndex(
                {
                    fileInfoIndex: this.deps.fileInfoIndex,
                    documentManager,
                    pathResolver: this.deps.pathResolver,
                    externalMetadataProvider: this.deps.externalMetadataProvider
                },
                snapshot,
                eligible.keysToIndex
            )

            const result = await execute({
                hierarchy,
                pathEpoch,
                inheritNestedImports,
                isUriInWorkspace
            })

            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }
            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace or open documents changed repeatedly during type hierarchy lookup.'
        )
    }
}

export default TypeHierarchyProvider
