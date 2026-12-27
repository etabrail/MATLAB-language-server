// Copyright 2026 The MathWorks, Inc.

import { ErrorCodes, Location, Range, ResponseError, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { FileIndexEntry, TrackedFileInfoView } from '../../indexing/FileInfoIndex'
import {
    DefinitionSnapshot,
    PrepareDefinitionSessionOptions,
    DefinitionDependencies,
    getPreferredMethodLocation,
    getClassdefDeclarationLocation
} from './DefinitionResults'
import {
    ActiveImportsSnapshot,
    collectOwnedScopes,
    findOpenDocumentByUri,
    parseEventDeclarations,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { ExternalFileTargetKind } from './ExternalTarget'
import {
    ClassNameResolutionDeps,
    resolveClassByName as resolveSharedClassByName,
    ResolvedClassHandle
} from '../../indexing/StaticReceiverTypeResolver'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import {
    ExpressionFileResolution,
    isRegularFilePath,
    resolveExpressionFileOnly
} from '../../indexing/ExpressionFileResolver'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    getAssociatedClassdefUriFromClassFolder,
    isPathWithinFolder,
    joinNormalizedPath,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'

function computeActiveDocumentRootUri (canonicalUri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(canonicalUri)
    if (fsPath == null) {
        return null
    }
    let dir = dirnameNormalizedPath(fsPath)
    for (let depth = 0; depth < 32; depth++) {
        const sepIdx = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))
        const base = sepIdx >= 0 ? dir.slice(sepIdx + 1) : dir
        if (!base.startsWith('+') && !base.startsWith('@') && base.toLowerCase() !== 'private') {
            break
        }
        const parent = dirnameNormalizedPath(dir)
        if (parent === dir || parent.length === 0) {
            break
        }
        dir = parent
    }
    // Never treat a filesystem/drive root (e.g. `C:/` or `/`) as a local project root
    if (dir.length === 0 || dirnameNormalizedPath(dir) === dir) {
        return null
    }
    return toCanonicalFileUri(dir)
}

export interface DefinitionContext extends DefinitionSnapshot {
    readonly deps: DefinitionDependencies
    readonly documentManager: TextDocuments<TextDocument>
    readonly trackedView: TrackedFileInfoView | undefined
    readonly skipBuiltinFallback: boolean
    readonly classResolutionDeps: ClassNameResolutionDeps
    readonly readEntry: (uri: string) => Readonly<FileIndexEntry> | undefined
    readonly resolveClassByName: (
        rawClassName: string,
        contextUri: string,
        activeImports?: ActiveImportsSnapshot
    ) => Promise<ResolvedClassHandle>
    readonly resolvePrivateFile: (bareName: string, contextUri: string) => Promise<string | null>
    readonly resolveExpressionFile: (
        expr: string,
        contextUri: string
    ) => Promise<ExpressionFileResolution>
    readonly resolveExternalMFileLocation: (
        fileUri: string,
        fileFsPath: string,
        symbolName: string,
        memberOnly: boolean
    ) => Promise<{ location: Location, inferredKind?: ExternalFileTargetKind }>
}

/** Capture one document revision and keep all path and file lookups local to the request. */
export async function prepareDefinitionContext (
    deps: DefinitionDependencies,
    targetUri: string,
    openDocument: TextDocument | null,
    documentManager: TextDocuments<TextDocument>,
    options: PrepareDefinitionSessionOptions
): Promise<DefinitionContext> {
    const canonicalUri = toCanonicalFileUri(targetUri)
    const trackedView: TrackedFileInfoView | undefined = options.trackedView
    const skipBuiltinFallback = options.skipBuiltinFallback === true
    const readEntry = (uri: string): Readonly<FileIndexEntry> | undefined =>
        trackedView != null ? trackedView.getEntry(uri) : deps.fileInfoIndex.getEntry(uri)

    const flushOpenDocumentParse = async (doc: TextDocument): Promise<boolean> => {
        if (typeof deps.documentIndexer.ensureDocumentParsed === 'function') {
            return await deps.documentIndexer.ensureDocumentParsed(doc)
        }
        return await deps.documentIndexer.ensureDocumentIndexIsUpdated(doc)
    }

    if (options.skipInitialTargetPreparation !== true) {
        // Targeted on-demand readiness: drain any pending watched-file mutations
        // and flush open-buffer AST parses WITHOUT joining an active full-workspace scan.
        if (deps.workspaceIndexer != null && typeof deps.workspaceIndexer.awaitPendingMutations === 'function') {
            await deps.workspaceIndexer.awaitPendingMutations()
        }
        let flushedTarget = true
        if (openDocument != null) {
            flushedTarget = await flushOpenDocumentParse(openDocument)
        }
        if (typeof deps.documentIndexer.ensureAllOpenDocumentsParsed === 'function') {
            await deps.documentIndexer.ensureAllOpenDocumentsParsed(documentManager.all())
        } else {
            await deps.documentIndexer.ensureAllOpenDocumentsIndexed(documentManager.all())
        }

        const targetEntry = readEntry(canonicalUri)
        if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
            const reason = targetEntry?.status === 'skippedSizeLimit'
                ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
                : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
            reportTelemetry(RequestType.Definition, 'File not indexed')
            throw new ResponseError(ErrorCodes.InternalError, reason)
        }
    }

    const syncedClassFolders = new Set<string>(
        (options.preSyncedClassFolders ?? []).map(folder => canonicalFileKey(folder))
    )
    const ensureFileIndexed = async (uri: string): Promise<Readonly<FileIndexEntry> | undefined> => {
        const targetCanonical = toCanonicalFileUri(uri)
        const openDoc = findOpenDocumentByUri(documentManager, targetCanonical)
        if (openDoc != null) {
            await flushOpenDocumentParse(openDoc)
        } else {
            // Pre-check raw index before pinning so a first lazy load does not pin absence and invalidate itself.
            const existing = deps.fileInfoIndex.getEntry(targetCanonical)
            if (existing == null || (existing.status == null && existing.lifecycleState === 'closed')) {
                if (typeof deps.indexer.indexFileFromDisk === 'function') {
                    await deps.indexer.indexFileFromDisk(targetCanonical)
                } else if (typeof deps.indexer.indexFile === 'function') {
                    await deps.indexer.indexFile(targetCanonical)
                }
            }
        }

        const rawAfterIndex = deps.fileInfoIndex.getEntry(targetCanonical)
        const classDefFolder = rawAfterIndex?.codeInfo?.classDefFolder ??
            (() => {
                const assoc = getAssociatedClassdefUriFromClassFolder(targetCanonical)
                if (assoc == null) {
                    return undefined
                }
                const assocFs = tryGetNormalizedFsPath(assoc)
                return assocFs != null ? toCanonicalFileUri(dirnameNormalizedPath(assocFs)) : undefined
            })()

        if (classDefFolder != null) {
            const folderKey = canonicalFileKey(classDefFolder)
            if (!syncedClassFolders.has(folderKey)) {
                syncedClassFolders.add(folderKey)
                if (deps.workspaceIndexer != null && typeof deps.workspaceIndexer.indexClassFolderSiblings === 'function') {
                    await deps.workspaceIndexer.indexClassFolderSiblings(classDefFolder, { doNotJoinActiveWorkspaceScan: true })
                } else if (typeof deps.indexer.indexFolders === 'function') {
                    await deps.indexer.indexFolders([classDefFolder])
                }
            }
            trackedView?.recordClassFolderDependency(classDefFolder)
        }

        return readEntry(targetCanonical)
    }

    // Ensure @Class siblings for the active target itself if it is inside an @Class folder
    const initialEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (initialEntry?.codeInfo?.classDefFolder != null || getAssociatedClassdefUriFromClassFolder(canonicalUri) != null) {
        await ensureFileIndexed(canonicalUri)
    }

    const refreshedEntry = readEntry(canonicalUri)
    const codeInfo = refreshedEntry?.status === 'ok' ? refreshedEntry.codeInfo : undefined
    if (codeInfo == null) {
        throw new ResponseError(
            ErrorCodes.InternalError,
            refreshedEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`
        )
    }

    const sourceIndex = SourceIndex.forEntry(refreshedEntry, documentManager, trackedView)

    let pathEpoch = deps.pathSynchronizer?.getPathEpoch() ?? 0
    if (deps.pathSynchronizer != null && typeof deps.pathSynchronizer.ensurePathReady === 'function') {
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                `MATLAB path synchronization failed: ${String(err)}`
            )
        }
    }

    const workspaceFolderUris = deps.workspaceIndexer != null &&
        typeof deps.workspaceIndexer.getWorkspaceFolderUris === 'function'
        ? deps.workspaceIndexer.getWorkspaceFolderUris()
        : []
    const activeDocKey = canonicalFileKey(canonicalUri)
    const activeDocRootUri = computeActiveDocumentRootUri(canonicalUri)
    const openDocKeys = new Set<string>(documentManager.all().map(d => canonicalFileKey(d.uri)))

    const isUriInWorkspace = (uri: string): boolean => {
        if (workspaceFolderUris.length > 0) {
            return workspaceFolderUris.some(root => isPathWithinFolder(uri, root))
        }
        // No workspace folders configured (single-file / folderless session):
        // treat only the active document, open documents, and files within the active document's root
        // as local user code so MATLAB toolbox / external paths are still classified as `external`.
        const key = canonicalFileKey(uri)
        if (key === activeDocKey || openDocKeys.has(key)) {
            return true
        }
        if (activeDocRootUri != null) {
            return isPathWithinFolder(uri, activeDocRootUri)
        }
        return false
    }

    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex)

    // Per-session memoization caches so multi-site consumers avoid redundant MVM/filesystem work
    const privateFileCache = new Map<string, string | null>()
    const expressionFileCache = new Map<string, ExpressionFileResolution>()
    const externalMFileCache = new Map<string, { location: Location, inferredKind?: ExternalFileTargetKind }>()
    const openDocsByKey = new Map<string, TextDocument>()
    for (const doc of documentManager.all()) {
        openDocsByKey.set(canonicalFileKey(doc.uri), doc)
    }

    // Private Folder Resolution (`<dir>/private/<name>.m` or `@Class/private/`)
    const resolvePrivateFile = async (bareName: string, contextUri: string): Promise<string | null> => {
        if (bareName.includes('.')) {
            return null
        }
        const cacheKey = `${canonicalFileKey(contextUri)}\0${bareName}`
        if (privateFileCache.has(cacheKey)) {
            return privateFileCache.get(cacheKey) ?? null
        }
        const candidateDirs: string[] = []
        const ctxFs = tryGetNormalizedFsPath(contextUri)
        if (ctxFs != null) {
            candidateDirs.push(dirnameNormalizedPath(ctxFs))
        }
        const ctxEntry = readEntry(contextUri)
        const classFolder = ctxEntry?.codeInfo?.classDefFolder
        if (classFolder != null) {
            const classFolderFs = tryGetNormalizedFsPath(classFolder)
            if (classFolderFs != null && !candidateDirs.some(d => canonicalFileKey(d) === canonicalFileKey(classFolderFs))) {
                candidateDirs.push(classFolderFs)
            }
        }

        for (const dir of candidateDirs) {
            const privateDir = joinNormalizedPath(dir, 'private')
            const directFile = joinNormalizedPath(privateDir, `${bareName}.m`)
            const directUri = toCanonicalFileUri(directFile)
            if (openDocsByKey.has(canonicalFileKey(directUri)) || await isRegularFilePath(directFile)) {
                privateFileCache.set(cacheKey, directUri)
                return directUri
            }
            const privateClassFile = joinNormalizedPath(joinNormalizedPath(privateDir, `@${bareName}`), `${bareName}.m`)
            const privateClassUri = toCanonicalFileUri(privateClassFile)
            if (openDocsByKey.has(canonicalFileKey(privateClassUri)) || await isRegularFilePath(privateClassFile)) {
                privateFileCache.set(cacheKey, privateClassUri)
                return privateClassUri
            }
        }
        privateFileCache.set(cacheKey, null)
        return null
    }

    // PathResolver wrapper distinguishing file / directory / not_found
    const resolveExpressionFile = async (
        expr: string,
        contextUri: string
    ): Promise<ExpressionFileResolution> => {
        const cacheKey = `${canonicalFileKey(contextUri)}\0${expr}`
        const cached = expressionFileCache.get(cacheKey)
        if (cached != null) {
            return cached
        }
        const result = await resolveExpressionFileOnly(expr, contextUri, '', deps.pathResolver)
        if (result.status === 'error') {
            throw new ResponseError(
                ErrorCodes.InternalError,
                `PathResolver failed while resolving "${expr}": ${result.message}`
            )
        }
        expressionFileCache.set(cacheKey, result)
        return result
    }

    // Resolve a class name -> workspace_class | external_class | ambiguous | not_found
    const classResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        trackedView,
        pathResolver: deps.pathResolver,
        documentManager,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch,
        isUriInWorkspace,
        ensureFileIndexed,
        resolvePrivateFile,
        resolveExpressionFile
    }

    const resolveClassByName = async (
        rawClassName: string,
        contextUri: string,
        activeImports?: ActiveImportsSnapshot
    ): Promise<ResolvedClassHandle> => {
        return await resolveSharedClassByName(
            rawClassName,
            contextUri,
            activeImports,
            classResolutionDeps
        )
    }

    // On-demand external `.m` indexing to recover exact declaration ranges
    const resolveExternalMFileLocation = async (
        fileUri: string,
        fileFsPath: string,
        symbolName: string,
        memberOnly: boolean
    ): Promise<{ location: Location, inferredKind?: ExternalFileTargetKind }> => {
        const canonicalTargetUri = toCanonicalFileUri(fileUri)
        const cacheKey = `${canonicalFileKey(canonicalTargetUri)}\0${symbolName}\0${memberOnly ? '1' : '0'}`
        const cached = externalMFileCache.get(cacheKey)
        if (cached != null) {
            return cached
        }
        const fallbackLoc = Location.create(canonicalTargetUri, Range.create(0, 0, 0, 0))
        if (!FileNameUtils.isMFile(fileFsPath)) {
            const res = { location: fallbackLoc }
            externalMFileCache.set(cacheKey, res)
            return res
        }
        const cacheAndReturn = (
            res: { location: Location, inferredKind?: ExternalFileTargetKind }
        ): { location: Location, inferredKind?: ExternalFileTargetKind } => {
            externalMFileCache.set(cacheKey, res)
            return res
        }
        try {
            const extEntry = await ensureFileIndexed(fileUri)
            const extCodeInfo = extEntry?.status === 'ok' ? extEntry.codeInfo : undefined
            if (extCodeInfo == null) {
                return cacheAndReturn({ location: fallbackLoc })
            }
            const extClassScope = extCodeInfo.globalScopeInfo.classScope
            if (!memberOnly) {
                if (extClassScope?.classdefInfo?.declarationNameId.name === symbolName) {
                    return cacheAndReturn({
                        location: getClassdefDeclarationLocation(extClassScope.classdefInfo),
                        inferredKind: 'class'
                    })
                }
                const extPrimaryFn = extCodeInfo.globalScopeInfo.functionScopes.get(symbolName)
                if (extPrimaryFn?.isPublic === true && extPrimaryFn.functionScopeInfo != null && !extPrimaryFn.isMethod) {
                    return cacheAndReturn({
                        location: Location.create(canonicalTargetUri, extPrimaryFn.functionScopeInfo.declarationNameId.range),
                        inferredKind: 'function'
                    })
                }
            }
            const extOwnerClass = extClassScope ?? extCodeInfo.associatedClassInfo
            const extOwnerClassdef = extOwnerClass?.classdefInfo
            if (extOwnerClass != null && extOwnerClassdef != null) {
                const extOwnerUri = extOwnerClassdef.parentScope.codeInfo.uri
                const extOwnerEntry = readEntry(extOwnerUri)
                const extSourceIndex = SourceIndex.forEntry(extOwnerEntry, documentManager, trackedView)
                const method = extOwnerClass.functionScopes.get(symbolName)
                if (method != null && !method.isConstructor) {
                    const methodLoc = getPreferredMethodLocation(method)
                    if (methodLoc != null) {
                        return cacheAndReturn({ location: methodLoc, inferredKind: 'method' })
                    }
                }
                const prop = extOwnerClass.properties.get(symbolName)
                if (prop != null) {
                    return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), prop.range), inferredKind: 'property' })
                }
                const enumMember = extOwnerClass.enumerations.get(symbolName)
                if (enumMember != null) {
                    return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), enumMember.range), inferredKind: 'property' })
                }
                if (extSourceIndex != null && extOwnerClassdef.eventsBlocks.length > 0) {
                    const ev = parseEventDeclarations(extSourceIndex, extOwnerClassdef).find(e => e.name === symbolName)
                    if (ev != null) {
                        return cacheAndReturn({ location: Location.create(toCanonicalFileUri(extOwnerUri), ev.range), inferredKind: 'event' })
                    }
                }
            }
            if (!memberOnly && extClassScope == null && extCodeInfo.globalScopeInfo.functionScopes.size === 0) {
                return cacheAndReturn({ location: fallbackLoc, inferredKind: 'script' })
            }
        } catch {
            // External files may be unreadable, oversized, or unparseable; gracefully fall back to (0,0)
        }
        return cacheAndReturn({ location: fallbackLoc })
    }

    const checkBuiltins = async (names: readonly string[]): Promise<ReadonlySet<string>> => {
        if (typeof deps.pathResolver.checkBuiltins === 'function') {
            return await deps.pathResolver.checkBuiltins(names)
        }
        return new Set<string>()
    }

    return {
        deps,
        canonicalUri,
        codeInfo,
        documentManager,
        sourceIndex,
        ownedScopes,
        pathEpoch,
        trackedView,
        skipBuiltinFallback,
        isUriInWorkspace,
        ensureFileIndexed,
        readEntry,
        classResolutionDeps,
        resolveClassByName,
        resolvePrivateFile,
        resolveExpressionFile,
        resolveExternalMFileLocation,
        checkBuiltins
    }
}
