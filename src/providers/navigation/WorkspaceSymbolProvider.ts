// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    LSPErrorCodes,
    ResponseError,
    SymbolInformation,
    SymbolKind,
    TextDocuments,
    WorkspaceSymbolParams
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import FileInfoIndex from '../../indexing/FileInfoIndex'
import Indexer from '../../indexing/Indexer'
import MatlabSymbolCatalog, {
    makePartialEmptySymbolQueryResult,
    makeUnsupportedSymbolQueryResult,
    SymbolMatchMode,
    SymbolQueryParams,
    SymbolQueryResult,
    SymbolQueryScope,
    SymbolQueryView,
    SymbolSelector
} from '../../indexing/MatlabSymbolCatalog'
import { parseMatlabPathContext, SymbolPathSegment } from '../../indexing/MatlabSymbolTree'
import WorkspaceIndexer, { WorkspaceIndexState } from '../../indexing/WorkspaceIndexer'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    collectEligibleWorkspaceKeys,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../indexing/WorkspaceAnalysisSnapshot'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    isFileUri,
    isPathWithinFolder,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import PathResolver from './PathResolver'

export interface WorkspaceSymbolProviderDependencies {
    readonly matlabLifecycleManager: MatlabLifecycleManager
    readonly fileInfoIndex: FileInfoIndex
    readonly documentIndexer: DocumentIndexer
    readonly indexer?: Indexer
    readonly workspaceIndexer?: WorkspaceIndexer
    readonly pathSynchronizer?: PathSynchronizer
    readonly pathResolver?: PathResolver
    readonly workspaceIndexTimeoutMs?: number
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2
const VALID_MATCH_MODES = new Set<string>(['exact', 'suffix', 'substring', 'anchoredSubstring'])
const VALID_VIEWS = new Set<string>(['physical', 'logical'])
const VALID_SYMBOL_KINDS = new Set<number>(
    (Object.values(SymbolKind) as unknown[]).filter((v): v is number => typeof v === 'number')
)

function invalidParams (message: string): ResponseError<void> {
    return new ResponseError(ErrorCodes.InvalidParams, `Invalid matlab/querySymbols parameters: ${message}`)
}

function validateFileUriField (value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0 || !isFileUri(value)) {
        throw invalidParams(`${fieldName} must be a valid local file:// URI.`)
    }
    if (tryGetNormalizedFsPath(value) == null) {
        throw invalidParams(`${fieldName} must resolve to a valid local filesystem path.`)
    }
    return toCanonicalFileUri(value)
}

function validatePathSegment (raw: unknown, context: string): SymbolPathSegment {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw invalidParams(`${context} must be an object.`)
    }
    const obj = raw as Record<string, unknown>
    const name = obj.name
    if (typeof name !== 'string' || name.length === 0) {
        throw invalidParams(`${context}.name must be a non-empty string.`)
    }
    if (obj.overloadIndex !== undefined) {
        if (typeof obj.overloadIndex !== 'number' || !Number.isInteger(obj.overloadIndex) || obj.overloadIndex < 0) {
            throw invalidParams(`${context}.overloadIndex must be a non-negative integer.`)
        }
        return { name, overloadIndex: obj.overloadIndex }
    }
    return { name }
}

function validateMatchMode (raw: unknown, fieldName: string): SymbolMatchMode {
    if (typeof raw !== 'string' || !VALID_MATCH_MODES.has(raw)) {
        throw invalidParams(`${fieldName} must be one of 'exact', 'suffix', 'substring', or 'anchoredSubstring'.`)
    }
    return raw as SymbolMatchMode
}

function validateKindArray (raw: unknown, fieldName: string): readonly SymbolKind[] | undefined {
    if (raw === undefined) {
        return undefined
    }
    if (!Array.isArray(raw)) {
        throw invalidParams(`${fieldName} must be an array of SymbolKind integers.`)
    }
    const kinds: SymbolKind[] = []
    for (const item of raw) {
        if (typeof item !== 'number' || !Number.isInteger(item) || !VALID_SYMBOL_KINDS.has(item)) {
            throw invalidParams(`${fieldName} contains invalid SymbolKind value: ${String(item)}.`)
        }
        kinds.push(item as SymbolKind)
    }
    return kinds
}

function validateSymbolQueryParams (rawParams: unknown): SymbolQueryParams {
    if (typeof rawParams !== 'object' || rawParams === null || Array.isArray(rawParams)) {
        throw invalidParams('params must be an object.')
    }
    const params = rawParams as Record<string, unknown>

    // Validate scope
    const rawScope = params.scope
    if (typeof rawScope !== 'object' || rawScope === null || Array.isArray(rawScope)) {
        throw invalidParams('scope must be an object.')
    }
    const scopeObj = rawScope as Record<string, unknown>
    let scope: SymbolQueryScope
    if (scopeObj.kind === 'workspace') {
        scope = { kind: 'workspace' }
    } else if (scopeObj.kind === 'directory') {
        scope = { kind: 'directory', uri: validateFileUriField(scopeObj.uri, 'scope.uri') }
    } else if (scopeObj.kind === 'file') {
        scope = { kind: 'file', uri: validateFileUriField(scopeObj.uri, 'scope.uri') }
    } else {
        throw invalidParams("scope.kind must be 'workspace', 'directory', or 'file'.")
    }

    // Validate selector
    const rawSelector = params.selector
    if (typeof rawSelector !== 'object' || rawSelector === null || Array.isArray(rawSelector)) {
        throw invalidParams('selector must be an object.')
    }
    const selObj = rawSelector as Record<string, unknown>
    let selector: SymbolSelector
    if (selObj.kind === 'all') {
        if (selObj.topLevelOnly !== undefined && typeof selObj.topLevelOnly !== 'boolean') {
            throw invalidParams('selector.topLevelOnly must be a boolean.')
        }
        selector = selObj.topLevelOnly === true
            ? { kind: 'all', topLevelOnly: true }
            : { kind: 'all' }
    } else if (selObj.kind === 'namePath') {
        if (!Array.isArray(selObj.segments) || selObj.segments.length === 0) {
            throw invalidParams('selector.segments must be a non-empty array for namePath selectors.')
        }
        const segments = selObj.segments.map((s, idx) => validatePathSegment(s, `selector.segments[${idx}]`))
        const matchMode = validateMatchMode(selObj.matchMode, 'selector.matchMode')
        selector = { kind: 'namePath', segments, matchMode }
    } else if (selObj.kind === 'qualifiedName') {
        if (typeof selObj.qualifiedPath !== 'string' || selObj.qualifiedPath.length === 0) {
            throw invalidParams('selector.qualifiedPath must be a non-empty string for qualifiedName selectors.')
        }
        let overloadIndex: number | undefined
        if (selObj.overloadIndex !== undefined) {
            if (typeof selObj.overloadIndex !== 'number' || !Number.isInteger(selObj.overloadIndex) || selObj.overloadIndex < 0) {
                throw invalidParams('selector.overloadIndex must be a non-negative integer.')
            }
            overloadIndex = selObj.overloadIndex
        }
        let localSegments: SymbolPathSegment[] | undefined
        if (selObj.localSegments !== undefined) {
            if (!Array.isArray(selObj.localSegments)) {
                throw invalidParams('selector.localSegments must be an array.')
            }
            localSegments = selObj.localSegments.map((s, idx) => validatePathSegment(s, `selector.localSegments[${idx}]`))
        }
        const matchMode = validateMatchMode(selObj.matchMode, 'selector.matchMode')
        selector = {
            kind: 'qualifiedName',
            qualifiedPath: selObj.qualifiedPath,
            ...(overloadIndex != null ? { overloadIndex } : {}),
            ...(localSegments != null && localSegments.length > 0 ? { localSegments } : {}),
            matchMode
        }
    } else {
        throw invalidParams("selector.kind must be 'all', 'namePath', or 'qualifiedName'.")
    }

    // Validate view
    const rawView = params.view
    if (typeof rawView !== 'string' || !VALID_VIEWS.has(rawView)) {
        throw invalidParams("view must be 'physical' or 'logical'.")
    }
    const view = rawView as SymbolQueryView

    // Validate kind filters
    const includeKinds = validateKindArray(params.includeKinds, 'includeKinds')
    const excludeKinds = validateKindArray(params.excludeKinds, 'excludeKinds')

    // Validate depth
    const rawDepth = params.depth
    if (typeof rawDepth !== 'number' || !Number.isInteger(rawDepth) || rawDepth < 0) {
        throw invalidParams('depth must be a non-negative integer.')
    }

    return {
        scope,
        selector,
        view,
        ...(includeKinds !== undefined ? { includeKinds } : {}),
        ...(excludeKinds !== undefined ? { excludeKinds } : {}),
        depth: rawDepth
    }
}

function findOpenDocumentByCanonicalKey (
    documentManager: TextDocuments<TextDocument>,
    targetCanonicalKey: string
): TextDocument | undefined {
    for (const doc of documentManager.all()) {
        if (canonicalFileKey(doc.uri) === targetCanonicalKey) {
            return doc
        }
    }
    return undefined
}

function keyToPathCandidate (canonicalKey: string, fileInfoIndex: FileInfoIndex): string {
    const entry = fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
    if (entry != null) {
        return entry.uri
    }
    return canonicalKey.startsWith('file:') ? canonicalKey.slice(5) : canonicalKey
}

class WorkspaceSymbolProvider {
    constructor (private readonly deps: WorkspaceSymbolProviderDependencies) {}

    /**
     * Handles standard LSP `workspace/symbol` requests (e.g. VS Code Ctrl+T / Cmd+T).
     *
     * Strictly passive: never launches MATLAB, never blocks on startup, and returns `[]`
     * when MATLAB is disconnected, `indexWorkspace` is disabled, or the workspace index is idle/failed.
     */
    async handleWorkspaceSymbolRequest (
        params: WorkspaceSymbolParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolInformation[]> {
        if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
            return []
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return []
        }

        const workspaceIndexer = this.deps.workspaceIndexer
        if (workspaceIndexer == null) {
            return []
        }

        const wsState = workspaceIndexer.getState()
        if (wsState.state === 'idle' || wsState.state === 'failed') {
            return []
        }

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager,
            fileInfoIndex: this.deps.fileInfoIndex,
            workspaceIndexer
        })

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: eligible.keysToIndex,
            failedFiles: eligible.failedFiles,
            skippedFiles: eligible.skippedFiles,
            fileInfoIndex: this.deps.fileInfoIndex
        })

        return catalog.queryForStandardWorkspaceSymbol(params.query ?? '')
    }

    /**
     * Handles custom `matlab/querySymbols` requests (protocol v2), serving authoritative
     * MATLAB qualification, logical `@Class` membership, prototype-to-implementation links,
     * exact selector matching, source revision records, and tri-state completeness verified
     * against an immutable analysis snapshot.
     */
    async handleQuerySymbolsRequest (
        rawParams: SymbolQueryParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolQueryResult> {
        const params = validateSymbolQueryParams(rawParams)

        if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
            return makeUnsupportedSymbolQueryResult(
                params.scope.kind,
                params.view,
                'MATLAB is not connected.'
            )
        }

        if (params.scope.kind === 'file') {
            return await this.handleFileScopedQuery(params, params.scope.uri, documentManager)
        }

        return await this.handleWorkspaceOrDirectoryQuery(params, documentManager)
    }

    private async handleFileScopedQuery (
        params: SymbolQueryParams,
        fileUri: string,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolQueryResult> {
        const fileKey = canonicalFileKey(fileUri)
        const ctx = parseMatlabPathContext(fileUri)
        const needsLogicalClassSiblings =
            params.view === 'logical' &&
            !ctx.isPrivate &&
            ctx.isClassdefFile &&
            params.depth > 0

        if (needsLogicalClassSiblings) {
            return await this.handleLogicalAtClassFileQuery(params, fileUri, fileKey, documentManager)
        }

        // Path A: single-file physical query (works even when indexWorkspace is false).
        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }

            const openDoc = findOpenDocumentByCanonicalKey(documentManager, fileKey)
            let directFailureReason: string | undefined
            let directSkippedReason: string | undefined

            if (openDoc != null) {
                if (typeof this.deps.documentIndexer.ensureDocumentParsed === 'function') {
                    await this.deps.documentIndexer.ensureDocumentParsed(openDoc)
                } else {
                    await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed([openDoc])
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(fileKey)
                const isCurrentOpenVersion =
                    entry != null &&
                    entry.lifecycleState === 'open' &&
                    entry.indexedOpenVersion === openDoc.version
                if (!isCurrentOpenVersion) {
                    directFailureReason = entry?.errorInfo ?? 'Open MATLAB document could not be indexed at its current version.'
                } else if (entry.status === 'skippedSizeLimit') {
                    directSkippedReason = entry.errorInfo ?? 'File exceeded maxFileSizeForAnalysis.'
                } else if (entry.status !== 'ok' || entry.codeInfo == null) {
                    directFailureReason = entry.errorInfo ?? 'Failed to parse open MATLAB document.'
                }
            } else {
                if (typeof this.deps.workspaceIndexer?.awaitPendingMutations === 'function') {
                    await this.deps.workspaceIndexer.awaitPendingMutations()
                }
                if (typeof this.deps.documentIndexer.awaitCloseReindexForUris === 'function') {
                    await this.deps.documentIndexer.awaitCloseReindexForUris([fileUri])
                }
                if (this.deps.indexer != null && typeof this.deps.indexer.ensureClosedFileIndexedFromDisk === 'function') {
                    const indexRes = await this.deps.indexer.ensureClosedFileIndexedFromDisk(fileUri)
                    if (indexRes.status === 'stale') {
                        continue
                    }
                    if (indexRes.status === 'unavailable') {
                        return makeUnsupportedSymbolQueryResult(
                            'file',
                            params.view,
                            indexRes.errorInfo ?? 'MATLAB MVM is not ready.'
                        )
                    }
                    if (indexRes.status === 'deleted') {
                        directFailureReason = 'Requested file does not exist on disk.'
                    } else if (indexRes.status === 'skippedSizeLimit') {
                        directSkippedReason = indexRes.errorInfo ?? 'File exceeded maxFileSizeForAnalysis.'
                    } else if (indexRes.status === 'error') {
                        directFailureReason = indexRes.errorInfo ?? 'Failed to index MATLAB file from disk.'
                    }
                }
            }

            const currentOpenAfterFlush = findOpenDocumentByCanonicalKey(documentManager, fileKey)
            if ((openDoc != null) !== (currentOpenAfterFlush != null)) {
                continue
            }
            if (openDoc != null && currentOpenAfterFlush != null && openDoc.version !== currentOpenAfterFlush.version) {
                continue
            }

            const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(fileKey)
            const snapGeneration = entry?.generation
            const snapSha256 = entry?.rawByteSha256
            const snapWasOpen = openDoc != null
            const snapOpenVersion = openDoc?.version

            let result: SymbolQueryResult
            if (directSkippedReason != null) {
                result = makePartialEmptySymbolQueryResult('file', params.view, directSkippedReason, [], [fileUri])
            } else if (directFailureReason != null) {
                result = makePartialEmptySymbolQueryResult('file', params.view, directFailureReason, [fileUri], [])
            } else {
                const catalog = MatlabSymbolCatalog.build({
                    eligibleKeys: new Set<string>([fileKey]),
                    failedFiles: [],
                    skippedFiles: [],
                    fileInfoIndex: this.deps.fileInfoIndex
                })
                result = catalog.query({
                    scopeKind: 'file',
                    view: params.view,
                    selector: params.selector,
                    includeKinds: params.includeKinds,
                    excludeKinds: params.excludeKinds,
                    depth: params.depth,
                    rootFileKey: fileKey
                })
            }

            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }

            const verifyOpenDoc = findOpenDocumentByCanonicalKey(documentManager, fileKey)
            const verifyEntry = this.deps.fileInfoIndex.getEntryByCanonicalKey(fileKey)
            const unchanged =
                snapWasOpen === (verifyOpenDoc != null) &&
                (!snapWasOpen || verifyOpenDoc?.version === snapOpenVersion) &&
                verifyEntry?.generation === snapGeneration &&
                verifyEntry?.rawByteSha256 === snapSha256

            if (!unchanged) {
                continue
            }

            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Target file changed during symbol query; retry request.'
        )
    }

    private async handleLogicalAtClassFileQuery (
        params: SymbolQueryParams,
        fileUri: string,
        fileKey: string,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolQueryResult> {
        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
            return makeUnsupportedSymbolQueryResult(
                'file',
                'logical',
                'Workspace indexing services are not initialized; logical @Class symbol queries require workspace indexing.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return makeUnsupportedSymbolQueryResult(
                'file',
                'logical',
                'MATLAB workspace indexing (indexWorkspace) is disabled; logical @Class symbol queries require workspace indexing.'
            )
        }

        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS
        const fileFsPath = tryGetNormalizedFsPath(fileUri)
        if (fileFsPath == null) {
            throw invalidParams('scope.uri must resolve to a valid local filesystem path.')
        }
        const classDefFolder = toCanonicalFileUri(dirnameNormalizedPath(fileFsPath))

        const snapshotDeps = {
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'MATLAB disconnected during symbol query.'
                )
            }

            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            let wsState: WorkspaceIndexState
            try {
                wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                return makePartialEmptySymbolQueryResult('file', 'logical', msg)
            }

            if (wsState.state === 'idle') {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }
            if (wsState.state === 'failed') {
                return makePartialEmptySymbolQueryResult(
                    'file',
                    'logical',
                    wsState.error ?? 'Workspace indexing failed.',
                    wsState.failedFiles.filter(u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'),
                    wsState.skippedFiles.filter(u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method')
                )
            }

            const workspaceRoots = typeof workspaceIndexer.getWorkspaceFolderUris === 'function'
                ? workspaceIndexer.getWorkspaceFolderUris()
                : []
            if (
                workspaceRoots.length > 0 &&
                !workspaceRoots.some(root => isPathWithinFolder(fileUri, root))
            ) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Requested @Class file is outside the indexed workspace folders.'
                )
            }

            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceEpoch: wsState.epoch,
                classDefFolder
            })

            const eligible = collectEligibleWorkspaceKeys(wsState, config, {
                documentManager,
                fileInfoIndex: this.deps.fileInfoIndex,
                workspaceIndexer
            })

            const inClassFailed = eligible.failedFiles.filter(
                u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'
            )
            const inClassSkipped = eligible.skippedFiles.filter(
                u => classifyClassFolderRelation(u, classDefFolder) === 'direct_method'
            )
            const targetIsTracked =
                eligible.keysToIndex.has(fileKey) ||
                inClassFailed.some(u => canonicalFileKey(u) === fileKey) ||
                inClassSkipped.some(u => canonicalFileKey(u) === fileKey)

            if (!targetIsTracked) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'Requested @Class file is not within the eligible indexed workspace.'
                )
            }

            const classEligibleKeys = new Set<string>()
            for (const key of eligible.keysToIndex) {
                const candidate = keyToPathCandidate(key, this.deps.fileInfoIndex)
                if (classifyClassFolderRelation(candidate, classDefFolder) === 'direct_method') {
                    classEligibleKeys.add(key)
                }
            }

            const errorParts: string[] = []
            if (wsState.state === 'partial') {
                if (wsState.error != null) {
                    errorParts.push(wsState.error)
                } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                    errorParts.push('Workspace discovery completed with partial results.')
                }
            }
            if (typeof workspaceIndexer.getClassFolderErrorState === 'function') {
                const folderErr = workspaceIndexer.getClassFolderErrorState(classDefFolder)
                if (folderErr != null && folderErr.status !== 'ok' && folderErr.error != null && !errorParts.includes(folderErr.error)) {
                    errorParts.push(folderErr.error)
                }
            }
            const discoveryError = errorParts.length > 0 ? errorParts.join('; ') : undefined

            const catalog = MatlabSymbolCatalog.build({
                eligibleKeys: classEligibleKeys,
                failedFiles: inClassFailed,
                skippedFiles: inClassSkipped,
                discoveryError,
                fileInfoIndex: this.deps.fileInfoIndex
            })

            const result = catalog.query({
                scopeKind: 'file',
                view: 'logical',
                selector: params.selector,
                includeKinds: params.includeKinds,
                excludeKinds: params.excludeKinds,
                depth: params.depth,
                rootFileKey: fileKey
            })

            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    'file',
                    'logical',
                    'MATLAB disconnected during symbol query.'
                )
            }
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace files changed during symbol query; retry request.'
        )
    }

    private async handleWorkspaceOrDirectoryQuery (
        params: SymbolQueryParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolQueryResult> {
        const scopeKind = params.scope.kind
        const dirUri = params.scope.kind === 'directory' ? params.scope.uri : null

        if (this.deps.workspaceIndexer == null || this.deps.pathSynchronizer == null) {
            return makeUnsupportedSymbolQueryResult(
                scopeKind,
                params.view,
                'Workspace indexing services are not initialized.'
            )
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return makeUnsupportedSymbolQueryResult(
                scopeKind,
                params.view,
                'MATLAB workspace indexing (indexWorkspace) is disabled.'
            )
        }

        const workspaceIndexer = this.deps.workspaceIndexer
        const pathSynchronizer = this.deps.pathSynchronizer
        const timeoutMs = this.deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS

        const snapshotDeps = {
            workspaceIndexer,
            pathSynchronizer,
            pathResolver: this.deps.pathResolver,
            fileInfoIndex: this.deps.fileInfoIndex,
            documentManager
        }

        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }

            // 1. Flush ALL open MATLAB documents inside every snapshot attempt
            await this.deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())

            // 2. Await single-flight workspace indexing barrier
            let wsState: WorkspaceIndexState
            try {
                wsState = await workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                return makePartialEmptySymbolQueryResult(scopeKind, params.view, msg)
            }

            if (wsState.state === 'idle') {
                return makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    params.view,
                    'Workspace indexing is disabled or unsupported by the client.'
                )
            }
            if (wsState.state === 'failed') {
                const failed = dirUri != null
                    ? wsState.failedFiles.filter(u => isPathWithinFolder(u, dirUri))
                    : wsState.failedFiles
                const skipped = dirUri != null
                    ? wsState.skippedFiles.filter(u => isPathWithinFolder(u, dirUri))
                    : wsState.skippedFiles
                return makePartialEmptySymbolQueryResult(
                    scopeKind,
                    params.view,
                    wsState.error ?? 'Workspace indexing failed.',
                    failed,
                    skipped
                )
            }

            if (dirUri != null) {
                const workspaceRoots = typeof workspaceIndexer.getWorkspaceFolderUris === 'function'
                    ? workspaceIndexer.getWorkspaceFolderUris()
                    : []
                if (
                    workspaceRoots.length > 0 &&
                    !workspaceRoots.some(root => isPathWithinFolder(dirUri, root))
                ) {
                    return makeUnsupportedSymbolQueryResult(
                        'directory',
                        params.view,
                        'Requested directory is outside the indexed workspace folders.'
                    )
                }
            }

            // 3. Capture immutable workspace snapshot
            const snapshot = captureWorkspaceAnalysisSnapshot(snapshotDeps, {
                workspaceEpoch: wsState.epoch
            })

            // 4. Reconcile eligible workspace files + open documents + failed/skipped files
            const eligible = collectEligibleWorkspaceKeys(wsState, config, {
                documentManager,
                fileInfoIndex: this.deps.fileInfoIndex,
                workspaceIndexer
            })

            let scopedKeys: ReadonlySet<string> = eligible.keysToIndex
            let scopedFailed: readonly string[] = eligible.failedFiles
            let scopedSkipped: readonly string[] = eligible.skippedFiles

            if (dirUri != null) {
                const filteredKeys = new Set<string>()
                for (const key of eligible.keysToIndex) {
                    const candidate = keyToPathCandidate(key, this.deps.fileInfoIndex)
                    if (isPathWithinFolder(candidate, dirUri)) {
                        filteredKeys.add(key)
                    }
                }
                scopedKeys = filteredKeys
                scopedFailed = eligible.failedFiles.filter(u => isPathWithinFolder(u, dirUri))
                scopedSkipped = eligible.skippedFiles.filter(u => isPathWithinFolder(u, dirUri))
            }

            let discoveryError: string | undefined
            if (wsState.state === 'partial') {
                if (wsState.error != null) {
                    discoveryError = wsState.error
                } else if (eligible.failedFiles.length === 0 && eligible.skippedFiles.length === 0) {
                    discoveryError = 'Workspace discovery completed with partial results.'
                }
            }

            // 5. Build computed MATLAB symbol catalog and execute exact query
            const catalog = MatlabSymbolCatalog.build({
                eligibleKeys: scopedKeys,
                failedFiles: scopedFailed,
                skippedFiles: scopedSkipped,
                discoveryError,
                fileInfoIndex: this.deps.fileInfoIndex
            })

            const result = catalog.query({
                scopeKind,
                view: params.view,
                selector: params.selector,
                includeKinds: params.includeKinds,
                excludeKinds: params.excludeKinds,
                depth: params.depth
            })

            // 6. Verify MATLAB remained connected and workspace snapshot remained unchanged
            if (!this.deps.matlabLifecycleManager.isMatlabConnected()) {
                return makeUnsupportedSymbolQueryResult(
                    scopeKind,
                    params.view,
                    'MATLAB disconnected during symbol query.'
                )
            }
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, snapshotDeps)) {
                continue
            }

            return result
        }

        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            'Workspace files changed during symbol query; retry request.'
        )
    }
}

export default WorkspaceSymbolProvider
