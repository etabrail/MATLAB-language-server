// Copyright 2025 - 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import {
    ErrorCodes,
    Location,
    LSPErrorCodes,
    PrepareRenameParams,
    Range,
    RenameFile,
    RenameParams,
    ResponseError,
    TextDocumentEdit,
    TextDocuments,
    TextEdit,
    WorkspaceEdit
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import FileInfoIndex, {
    FileIndexEntry,
    MatlabClassInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    NamedRange
} from '../../indexing/FileInfoIndex'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import { RequestType, findSelectedIdentifierComponent, reportTelemetry } from '../../indexing/SymbolSearchService'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from '../navigation/PathResolver'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../lifecycle/ClientCapabilitiesManager'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadataProvider,
    getWorkspaceMethodAttributes
} from '../../indexing/ClassHierarchyIndex'
import { ConsistencyInvalidatedError } from '../../indexing/MatlabNavigationSession'
import {
    analyzeMutation,
    MutationAnalysis,
    refuse,
    RefusalCode,
    RenameDraft,
    RenameRefusal
} from '../../refactoring/MutationAnalysis'
import {
    CrossFileReferencesDependencies,
    partialReferenceReason,
    findOpenDocumentByUri,
    resolveTargetDescriptor,
    TargetDescriptor
} from '../../indexing/CrossFileReferenceEngine'
import { captureWorkspaceAnalysisSnapshot } from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    classifyPropertyAttributes,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { evaluateMatlabContractGuards } from '../../refactoring/MatlabContractGuards'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    PlannedResourceRename,
    RenameCollisionInfo,
    validateMatlabRename
} from '../../refactoring/MatlabRenameValidator'
import {
    canonicalFileKey,
    isPathWithinFolder,
    joinNormalizedPath,
    normalizeFileSystemPath,
    normalizeMatlabSourceText,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'

export interface RenameCrossFileDependencies {
    readonly indexer: Indexer
    readonly pathResolver: PathResolver
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly renameEnvProvider: RenameEnvironmentProvider
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly workspaceIndexTimeoutMs?: number
}

const DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS = 60_000
const MAX_SNAPSHOT_ATTEMPTS = 2

function rejectRename (code: RefusalCode, reason: string, collisions: readonly RenameCollisionInfo[] = []): RenameRefusal {
    return { ...refuse(code, reason), collisions }
}

function getSourceIndexForEntry (
    entry: Readonly<FileIndexEntry> | undefined,
    documentManager: TextDocuments<TextDocument>
): SourceIndex | null {
    if (entry == null) {
        return null
    }
    const openDoc = findOpenDocumentByUri(documentManager, entry.uri)
    if (openDoc != null) {
        return new SourceIndex(normalizeMatlabSourceText(openDoc.getText()))
    }
    if (entry.normalizedSourceText != null) {
        return new SourceIndex(entry.normalizedSourceText)
    }
    return null
}

function isInPrivateFolder (uri: string): boolean {
    const normalized = uri.replace(/\\/g, '/')
    return /(?:^|\/)private\//i.test(normalized)
}

function getFileBasenameWithoutExt (uri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(uri)
    if (fsPath == null) {
        return null
    }
    const base = path.basename(fsPath)
    const ext = path.extname(base)
    if (ext.toLowerCase() !== '.m') {
        return null
    }
    return base.slice(0, base.length - ext.length)
}

function getParentFolderName (uri: string): string | null {
    const fsPath = tryGetNormalizedFsPath(uri)
    if (fsPath == null) {
        return null
    }
    return path.basename(path.dirname(fsPath))
}

function getFunctionScopeUri (fnScope: MatlabFunctionScopeInfo): string {
    let parent = fnScope.parentScope
    while ('parentScope' in parent) {
        parent = parent.parentScope
    }
    return toCanonicalFileUri(parent.codeInfo.uri)
}

function locationKey (uri: string, range: Range): string {
    return `${canonicalFileKey(uri)}:${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

/**
 * Verifies that `targetFsPath` is NOT a symbolic link, matches `expectedKind` (`'file'` or `'directory'`),
 * and its resolved `realpath` is strictly contained within at least one active workspace root's `realpath`.
 */
async function validateRenamePathNotSymlinkAndContained (
    targetFsPath: string,
    workspaceRootUris: readonly string[],
    expectedKind: 'file' | 'directory'
): Promise<{ ok: true } | { ok: false, reason: string }> {
    const normalizedTarget = normalizeFileSystemPath(targetFsPath)
    let lstat
    try {
        lstat = await fs.lstat(normalizedTarget)
    } catch (err: unknown) {
        return { ok: false, reason: `Cannot inspect rename source "${normalizedTarget}": ${String(err)}` }
    }
    if (lstat.isSymbolicLink()) {
        return { ok: false, reason: `Cannot safely rename symbolic link "${normalizedTarget}".` }
    }
    if (expectedKind === 'directory' && !lstat.isDirectory()) {
        return { ok: false, reason: `Expected directory at "${normalizedTarget}", found non-directory.` }
    }
    if (expectedKind === 'file' && !lstat.isFile()) {
        return { ok: false, reason: `Expected regular file at "${normalizedTarget}", found non-file.` }
    }

    let realTarget: string
    try {
        realTarget = normalizeFileSystemPath(await fs.realpath(normalizedTarget))
    } catch (err: unknown) {
        return { ok: false, reason: `Cannot resolve real path for "${normalizedTarget}": ${String(err)}` }
    }
    const realTargetUri = toCanonicalFileUri(realTarget)
    const realTargetKey = canonicalFileKey(realTargetUri)

    if (workspaceRootUris.length === 0) {
        return { ok: false, reason: 'No active workspace roots are available to validate rename containment.' }
    }

    let contained = false
    for (const rootUri of workspaceRootUris) {
        const rootFsPath = tryGetNormalizedFsPath(rootUri)
        if (rootFsPath == null) {
            continue
        }
        let realRoot: string
        try {
            realRoot = normalizeFileSystemPath(await fs.realpath(rootFsPath))
        } catch {
            continue
        }
        const realRootUri = toCanonicalFileUri(realRoot)
        if (canonicalFileKey(realRootUri) === realTargetKey) {
            return { ok: false, reason: `Refusing to rename workspace root "${normalizedTarget}".` }
        }
        if (isPathWithinFolder(realTargetUri, realRootUri)) {
            contained = true
            break
        }
    }

    if (!contained) {
        return { ok: false, reason: `Rename target "${normalizedTarget}" resolves outside configured workspace roots.` }
    }

    return { ok: true }
}

/**
 * Extracts the exact `<propName>` suffix range inside an inline `get.<propName>` or `set.<propName>`
 * declaration, verifying source text verbatim so we never corrupt an ambiguous accessor header.
 */
function extractAccessorPropertySuffixRange (
    sourceIndex: SourceIndex,
    declRange: Range,
    prefix: 'get.' | 'set.',
    propName: string
): Range | null {
    const startOffset = sourceIndex.positionToOffset(declRange.start)
    const endOffset = sourceIndex.positionToOffset(declRange.end)
    if (startOffset < 0 || endOffset <= startOffset || endOffset > sourceIndex.text.length) {
        return null
    }
    const rawSlice = sourceIndex.text.slice(startOffset, endOffset)
    const fullExpected = `${prefix}${propName}`
    if (rawSlice === fullExpected) {
        const suffixStart = startOffset + prefix.length
        return sourceIndex.rangeFromOffsets(suffixStart, endOffset)
    }
    if (rawSlice === propName && startOffset >= prefix.length) {
        const preceding = sourceIndex.text.slice(startOffset - prefix.length, startOffset)
        if (preceding === prefix) {
            return declRange
        }
    }
    return null
}

function findPropertyAccessors (
    classInfo: MatlabClassInfo,
    propName: string
): Array<{ prefix: 'get.' | 'set.', fnInfo: MatlabFunctionInfo }> {
    const results: Array<{ prefix: 'get.' | 'set.', fnInfo: MatlabFunctionInfo }> = []
    for (const prefix of ['get.', 'set.'] as const) {
        const acc = classInfo.functionScopes.get(`${prefix}${propName}`)
        if (acc != null) {
            results.push({ prefix, fnInfo: acc })
        }
    }
    return results
}

function extractTargetOldName (target: TargetDescriptor): string | null {
    switch (target.kind) {
        case 'local_file':
            return target.symbolName != null && target.symbolName.length > 0 ? target.symbolName : null
        case 'public_function':
        case 'class':
            return target.name.length > 0 ? target.name : null
        case 'local_class':
        case 'static_method':
        case 'private_static_method':
            return target.memberName.length > 0 ? target.memberName : null
        case 'none':
        case 'unsupported':
            return null
    }
}

class RenameSymbolProvider {
    constructor (
        protected matlabLifecycleManager: MatlabLifecycleManager,
        protected documentIndexer: DocumentIndexer,
        protected fileInfoIndex: FileInfoIndex,
        protected crossFileDeps: RenameCrossFileDependencies
    ) {}

    /**
     * Determines if a symbol that can be renamed exists at the specified position.
     *
     * @param params Parameters for the prepare rename request
     * @param documentManager The text document manager
     * @returns A range and placeholder text, or null if the symbol cannot be renamed
     */
    async prepareRename (
        params: PrepareRenameParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<{ range: Range, placeholder: string } | null> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.RenameSymbol, ActionErrorConditions.MatlabUnavailable)
            return null
        }

        const uri = params.textDocument.uri
        const textDocument = findOpenDocumentByUri(documentManager, uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.RenameSymbol, 'No document')
            return null
        }

        await this.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)

        const selectedIdentifierComponent: NamedRange | null = findSelectedIdentifierComponent(
            textDocument.uri, params.position, this.fileInfoIndex, documentManager, RequestType.RenameSymbol
        )
        if (selectedIdentifierComponent == null) {
            return null
        }

        const deps = this.crossFileDeps
        const canonicalUri = toCanonicalFileUri(textDocument.uri)
        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return null
        }
        const renameEnvInfo = await deps.renameEnvProvider.getEnvironmentInfo()
        if (renameEnvInfo == null) {
            return null
        }
        const refDeps: CrossFileReferencesDependencies = {
            fileInfoIndex: this.fileInfoIndex,
            documentManager,
            documentIndexer: this.documentIndexer,
            workspaceIndexer: deps.workspaceIndexer,
            pathSynchronizer: deps.pathSynchronizer,
            pathResolver: deps.pathResolver,
            indexer: deps.indexer,
            requestType: RequestType.RenameSymbol,
            externalMetadataProvider: deps.externalMetadataProvider,
            workspaceIndexTimeoutMs: deps.workspaceIndexTimeoutMs ?? DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS,
            inheritNestedImports: renameEnvInfo.isR2019bOrLater
        }

        const target = await resolveTargetDescriptor(canonicalUri, params.position, refDeps)
        if (target.kind === 'none' || target.kind === 'unsupported') {
            return null
        }

        if (target.selectedDeclarationKind === 'property_accessor') {
            return null
        }

        // Fast contract-guard screening for non-class targets (function-based test files, etc.)
        if (target.kind === 'public_function' || target.kind === 'local_file') {
            const guard = evaluateMatlabContractGuards({
                operation: 'rename',
                target,
                targetUri: canonicalUri,
                fileInfoIndex: this.fileInfoIndex,
                documentManager
            })
            if (guard.blocked) {
                return null
            }
        } else {
            // For class-related targets, run hierarchy-backed contract guards if workspace index is already ready
            const wsState = deps.workspaceIndexer.getState()
            if (wsState.state === 'complete') {
                const candidateKeys = new Set<string>(wsState.eligibleFileKeys)
                for (const doc of documentManager.all()) {
                    if (FileNameUtils.isMFile(doc.uri)) {
                        candidateKeys.add(canonicalFileKey(doc.uri))
                    }
                }
                const snapshot = captureWorkspaceAnalysisSnapshot(
                    {
                        workspaceIndexer: deps.workspaceIndexer,
                        pathSynchronizer: deps.pathSynchronizer,
                        pathResolver: deps.pathResolver,
                        fileInfoIndex: this.fileInfoIndex,
                        documentManager
                    },
                    { scannedFileKeys: candidateKeys }
                )
                const hierarchy = await buildClassHierarchyIndex(
                    {
                        fileInfoIndex: this.fileInfoIndex,
                        documentManager,
                        pathResolver: deps.pathResolver,
                        externalMetadataProvider: deps.externalMetadataProvider
                    },
                    snapshot,
                    candidateKeys
                )
                const guard = evaluateMatlabContractGuards({
                    operation: 'rename',
                    target,
                    targetUri: canonicalUri,
                    fileInfoIndex: this.fileInfoIndex,
                    documentManager,
                    hierarchy
                })
                if (guard.blocked) {
                    return null
                }
            }
        }

        return { range: selectedIdentifierComponent.range, placeholder: selectedIdentifierComponent.name }
    }

    /** Standard editor rename returns an edit without registering a mutation plan. */
    async handleRenameRequest (
        params: RenameParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<WorkspaceEdit | null> {
        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.RenameSymbol, 'No document')
            return null
        }

        // Keep the original cursor tied to one open document across connection, indexing and retries.
        const version = textDocument.version
        const generation = this.fileInfoIndex.getCurrentGeneration(textDocument.uri)
        const verifyTarget = (): void => {
            if (findOpenDocumentByUri(documentManager, textDocument.uri) !== textDocument ||
                textDocument.version !== version ||
                (generation != null && this.fileInfoIndex.getCurrentGeneration(textDocument.uri) !== generation)) {
                throw new ResponseError(LSPErrorCodes.ContentModified, 'The rename target changed or closed.')
            }
        }

        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.RenameSymbol, ActionErrorConditions.MatlabUnavailable)
            return null
        }

        verifyTarget()

        if (params.newName.trim().length === 0) {
            throw new ResponseError(ErrorCodes.InvalidRequest, 'New symbol name must be a non-empty string.')
        }
        let planned: RenameDraft | RenameRefusal | undefined
        for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
            const indexed = await this.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
            verifyTarget()
            if (!indexed) continue
            try {
                const analysis = await analyzeMutation({
                    ...this.crossFileDeps,
                    fileInfoIndex: this.fileInfoIndex,
                    documentIndexer: this.documentIndexer,
                    matlabLifecycleManager: this.matlabLifecycleManager
                }, documentManager, toCanonicalFileUri(textDocument.uri), params.position, 'rename')
                if (analysis.outcome === 'refused') {
                    throw new ResponseError(ErrorCodes.InvalidRequest, analysis.reason)
                }
                const draft = await this.planRename(analysis, params.newName)
                analysis.checkCurrent()
                planned = draft
                break
            } catch (err) {
                if (!(err instanceof ConsistencyInvalidatedError)) throw err
            } finally {
                verifyTarget()
            }
        }
        if (planned == null) {
            throw new ResponseError(LSPErrorCodes.ContentModified, 'Workspace or document changed repeatedly during rename.')
        }

        if (planned.outcome === 'refused') {
            throw new ResponseError(ErrorCodes.InvalidRequest, planned.reason)
        }

        const supportsDocChanges = ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges()
        const supportsRenameOp = ClientCapabilitiesManager.hasWorkspaceEditResourceOperation('rename')

        if (planned.hasResourceOperations && (!supportsDocChanges || !supportsRenameOp)) {
            throw new ResponseError(
                ErrorCodes.InvalidRequest,
                'Renaming this MATLAB symbol requires file/folder rename support (workspace.workspaceEdit.documentChanges and resourceOperations: ["rename"]).'
            )
        }

        if (!planned.hasResourceOperations && !supportsDocChanges) {
            // Use the text-only representation negotiated by the standard LSP client.
            const changes: Record<string, TextEdit[]> = {}
            for (const change of planned.workspaceEdit.documentChanges ?? []) {
                if ('textDocument' in change) {
                    const uri = change.textDocument.uri
                    const existing = changes[uri]
                    if (existing != null) {
                        existing.push(...change.edits)
                    } else {
                        changes[uri] = [...change.edits]
                    }
                }
            }
            return { changes }
        }

        return planned.workspaceEdit
    }

    async planRename (analysis: MutationAnalysis, newName: string): Promise<RenameDraft | RenameRefusal> {
        const { canonicalUri, position, documentManager, attempt, hierarchy, environment, eligibleWorkspaceKeys } = analysis
        const { target, result: refResult } = attempt

        // Classify confirmed string dispatch even when other sites remain unresolved.
        const collisions: RenameCollisionInfo[] = (attempt.nonIdentifierMatches ?? []).map(m => ({
            uri: m.location.uri,
            range: m.location.range,
            kind: m.source === 'string_dispatch' ? 'string_dispatch_reference' : 'run_script_reference',
            message: m.source === 'string_dispatch'
                ? `Literal string-dispatch reference (${m.expression}) cannot be safely renamed automatically.`
                : `Resolved script execution (${m.expression}) references this file by path and cannot be safely renamed automatically.`
        }))
        if (refResult.status === 'partial') {
            return { ...refuse('partial', partialReferenceReason(refResult), refResult), collisions }
        }
        if (collisions.length > 0) {
            return rejectRename('rejected', `Cannot safely rename symbol because of dynamic string/script reference: ${collisions[0].message}`, collisions)
        }

        const oldName = extractTargetOldName(target)
        if (oldName == null) {
            return rejectRename('unsupported', 'Could not determine the current identifier name for the selected symbol.')
        }

        if (newName === oldName) {
            return rejectRename('rejected', `New name "${newName}" is identical to the current symbol name.`)
        }

        // Evaluate shared bidirectional MatlabContractGuards (oldName & newName)
        const guard = evaluateMatlabContractGuards({
            operation: 'rename',
            target,
            targetUri: canonicalUri,
            newName,
            fileInfoIndex: this.fileInfoIndex,
            documentManager,
            hierarchy
        })
        if (guard.blocked) {
            return rejectRename(
                guard.status ?? 'unsupported',
                guard.reason ?? 'Symbol rename is blocked by a MATLAB implicit contract.'
            )
        }

        // Validate layout, physical file/@Class names, containment, accessor suffixes, & planned RenameFile ops
        const layoutOutcome = await this.planLayoutAndResourceRenames(
            target,
            oldName,
            newName,
            documentManager,
            hierarchy
        )
        analysis.checkCurrent()
        if (!layoutOutcome.ok) {
            return rejectRename(layoutOutcome.status, layoutOutcome.reason)
        }

        // Combine, deduplicate, and verify EVERY edited location's source text verbatim against `oldName`
        const rawLocations: Location[] = [
            ...refResult.locations,
            ...layoutOutcome.extraEditLocations
        ]
        const dedupLocations: Location[] = []
        const seenLocKeys = new Set<string>()
        for (const loc of rawLocations) {
            const canonLocUri = toCanonicalFileUri(loc.uri)
            const k = locationKey(canonLocUri, loc.range)
            if (seenLocKeys.has(k)) {
                continue
            }
            seenLocKeys.add(k)
            dedupLocations.push({ uri: canonLocUri, range: loc.range })
        }

        if (dedupLocations.length === 0) {
            return rejectRename('unsupported', `No editable occurrences found for symbol "${oldName}".`)
        }

        const editsBuild = this.buildVerifiedTextDocumentEdits(dedupLocations, oldName, newName, documentManager)
        if (!editsBuild.ok) {
            return rejectRename(editsBuild.status, editsBuild.reason)
        }

        // Run strict pre-rename validator (dynamic MVM namelengthmax/iskeyword, filesystem/sibling
        //    collisions, class-member collisions, serialized `which -all`/builtin/Simulink probes,
        //    and exact MathWorks 10-step caller-relative precedence simulation)
        const validation = await validateMatlabRename({
            target,
            targetUri: canonicalUri,
            targetPosition: position,
            oldName,
            newName,
            plannedRenames: layoutOutcome.plannedRenames,
            editedLocations: dedupLocations,
            matchedSites: attempt.matchedSites ?? [],
            fileInfoIndex: this.fileInfoIndex,
            documentManager,
            hierarchy,
            eligibleWorkspaceKeys: attempt.effectiveEligibleKeys ?? eligibleWorkspaceKeys,
            envInfo: environment,
            renameEnvProvider: this.crossFileDeps.renameEnvProvider
        })
        if (!validation.ok) {
            return rejectRename(validation.status, validation.reason, validation.collisions)
        }

        // Assemble deterministic `WorkspaceEdit.documentChanges`:
        //    (1) TextDocumentEdits (pre-rename URIs, reverse-offset sorted within each file)
        //    (2) Inner file RenameFiles (`@OldClass/OldClass.m -> @OldClass/NewClass.m`, `oldFn.m -> newFn.m`)
        //    (3) Enclosing directory RenameFiles (`@OldClass -> @NewClass`)
        const fileRenameOps: RenameFile[] = layoutOutcome.plannedRenames
            .filter(r => !r.isDir)
            .map(r => ({
                kind: 'rename',
                oldUri: r.oldUri,
                newUri: r.newUri,
                options: { overwrite: false, ignoreIfExists: false }
            }))
        const dirRenameOps: RenameFile[] = layoutOutcome.plannedRenames
            .filter(r => r.isDir)
            .map(r => ({
                kind: 'rename',
                oldUri: r.oldUri,
                newUri: r.newUri,
                options: { overwrite: false, ignoreIfExists: false }
            }))

        const documentChanges: Array<TextDocumentEdit | RenameFile> = [
            ...editsBuild.textDocumentEdits,
            ...fileRenameOps,
            ...dirRenameOps
        ]
        const workspaceEdit: WorkspaceEdit = { documentChanges }
        const hasResourceOperations = fileRenameOps.length > 0 || dirRenameOps.length > 0

        const fileCount = editsBuild.textDocumentEdits.length
        const renameCount = fileRenameOps.length + dirRenameOps.length
        const renameSuffix = renameCount > 0 ? ` and ${renameCount} file/folder rename(s)` : ''
        const summary = `Rename ${oldName} to ${newName} (${dedupLocations.length} edit(s) across ${fileCount} file(s)${renameSuffix})`

        return { outcome: 'draft', operation: 'rename', newName, workspaceEdit, summary, hasResourceOperations }
    }

    private async planLayoutAndResourceRenames (
        target: TargetDescriptor,
        oldName: string,
        newName: string,
        documentManager: TextDocuments<TextDocument>,
        hierarchy?: ClassHierarchyIndex
    ): Promise<
        | {
            readonly ok: true
            readonly plannedRenames: readonly PlannedResourceRename[]
            readonly extraEditLocations: readonly Location[]
        }
        | {
            readonly ok: false
            readonly status: RefusalCode
            readonly reason: string
        }
        > {
        const deps = this.crossFileDeps
        const workspaceRootUris = deps.workspaceIndexer.getWorkspaceFolderUris().map(u => toCanonicalFileUri(u))

        // ---- Case 1: File-local targets (`local_file`) ----
        if (target.kind === 'local_file') {
            return { ok: true, plannedRenames: [], extraEditLocations: [] }
        }

        // ---- Case 2: Public function (`public_function`) ----
        if (target.kind === 'public_function') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (isInPrivateFolder(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Renaming private/ folder functions is not supported.' }
            }
            const entry = this.fileInfoIndex.getEntry(defUri)
            const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
            if (entry == null || codeInfo == null) {
                return { ok: false, status: 'partial', reason: `Primary function file is not indexed: ${defUri}` }
            }
            if (codeInfo.globalScopeInfo.classScope != null || codeInfo.associatedClassInfo != null) {
                return { ok: false, status: 'unsupported', reason: 'Target file is a class or @Class member, not a standalone primary function.' }
            }
            const parentFolder = getParentFolderName(defUri)
            if (parentFolder?.startsWith('@') === true) {
                return { ok: false, status: 'unsupported', reason: 'Target file resides inside an @Class folder.' }
            }
            const fileBase = getFileBasenameWithoutExt(defUri)
            if (fileBase == null || fileBase !== oldName) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Function name "${oldName}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
                }
            }
            const defFsPath = tryGetNormalizedFsPath(defUri)
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const pathCheck = await validateRenamePathNotSymlinkAndContained(defFsPath, workspaceRootUris, 'file')
            if (!pathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: pathCheck.reason }
            }
            const newFsPath = joinNormalizedPath(path.dirname(defFsPath), `${newName}.m`)
            return {
                ok: true,
                plannedRenames: [{
                    oldUri: defUri,
                    newUri: toCanonicalFileUri(newFsPath),
                    oldFsPath: defFsPath,
                    newFsPath,
                    isDir: false
                }],
                extraEditLocations: []
            }
        }

        // ---- Case 3: Whole class (`class`, single-file classdef OR `@Class/Class.m`) ----
        if (target.kind === 'class') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (isInPrivateFolder(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Renaming classes inside private/ folders is not supported.' }
            }
            const entry = this.fileInfoIndex.getEntry(defUri)
            const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
            const classInfo = codeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            if (entry == null || codeInfo == null || classInfo == null) {
                return { ok: false, status: 'partial', reason: `Class definition file is not indexed: ${defUri}` }
            }
            if (classdefInfo == null) {
                return { ok: false, status: 'unsupported', reason: 'Legacy non-classdef @Class folders are not supported for rename.' }
            }
            const fileBase = getFileBasenameWithoutExt(defUri)
            if (fileBase == null || fileBase !== oldName) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Class name "${oldName}" does not match physical file basename "${fileBase ?? '<unknown>'}".`
                }
            }
            const defFsPath = tryGetNormalizedFsPath(defUri)
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const fileCheck = await validateRenamePathNotSymlinkAndContained(defFsPath, workspaceRootUris, 'file')
            if (!fileCheck.ok) {
                return { ok: false, status: 'unsupported', reason: fileCheck.reason }
            }

            // Ensure any constructor lives inside the classdef file (standard new-style MATLAB classdef)
            const extraEditLocations: Location[] = []
            const ctorInfo = classInfo.functionScopes.get(oldName)
            if (ctorInfo != null) {
                if (
                    ctorInfo.functionScopeInfo == null ||
                    canonicalFileKey(getFunctionScopeUri(ctorInfo.functionScopeInfo)) !== canonicalFileKey(defUri)
                ) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Constructor for class "${oldName}" is not defined inside ${oldName}.m.`
                    }
                }
                extraEditLocations.push({
                    uri: defUri,
                    range: ctorInfo.functionScopeInfo.declarationNameId.range
                })
            }

            const parentFolder = getParentFolderName(defUri)
            const isClassFolder = codeInfo.classDefFolder != null || parentFolder?.startsWith('@') === true
            if (!isClassFolder) {
                const newFsPath = joinNormalizedPath(path.dirname(defFsPath), `${newName}.m`)
                return {
                    ok: true,
                    plannedRenames: [{
                        oldUri: defUri,
                        newUri: toCanonicalFileUri(newFsPath),
                        oldFsPath: defFsPath,
                        newFsPath,
                        isDir: false
                    }],
                    extraEditLocations
                }
            }

            if (parentFolder !== `@${oldName}`) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Class name "${oldName}" does not match enclosing @Class folder "${parentFolder ?? '<unknown>'}".`
                }
            }
            const classFolderFsPath = path.dirname(defFsPath)
            const folderCheck = await validateRenamePathNotSymlinkAndContained(classFolderFsPath, workspaceRootUris, 'directory')
            if (!folderCheck.ok) {
                return { ok: false, status: 'unsupported', reason: folderCheck.reason }
            }

            const innerNewFsPath = joinNormalizedPath(classFolderFsPath, `${newName}.m`)
            const newFolderFsPath = joinNormalizedPath(path.dirname(classFolderFsPath), `@${newName}`)
            return {
                ok: true,
                plannedRenames: [
                    // 1. Inner classdef file rename inside `@OldClass/`
                    {
                        oldUri: defUri,
                        newUri: toCanonicalFileUri(innerNewFsPath),
                        oldFsPath: defFsPath,
                        newFsPath: innerNewFsPath,
                        isDir: false
                    },
                    // 2. Enclosing `@OldClass` -> `@NewClass` directory rename
                    {
                        oldUri: toCanonicalFileUri(classFolderFsPath),
                        newUri: toCanonicalFileUri(newFolderFsPath),
                        oldFsPath: classFolderFsPath,
                        newFsPath: newFolderFsPath,
                        isDir: true
                    }
                ],
                extraEditLocations
            }
        }

        // ---- Case 4: Strictly-private inline property (`local_class` property) ----
        if (target.kind === 'local_class' && target.memberKind === 'property') {
            const classEntry = this.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
            const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
            const classInfo = classCodeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            const sourceIndex = getSourceIndexForEntry(classEntry, documentManager)
            if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null || sourceIndex == null) {
                return { ok: false, status: 'partial', reason: 'Owning classdef source is unavailable.' }
            }
            const prop = classInfo.properties.get(oldName)
            if (prop == null) {
                return { ok: false, status: 'unsupported', reason: `Property "${oldName}" was not found on classdef.` }
            }
            const propAttrs = classifyPropertyAttributes(sourceIndex, classdefInfo, prop)
            if (propAttrs.isStrictlyPrivateAccess !== true || propAttrs.isConstant !== false || propAttrs.isAbstract !== false) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: 'Only strictly private, non-Constant, non-Abstract inline properties can be safely renamed.'
                }
            }

            // Atomically rename any inline `get.<oldName>` / `set.<oldName>` accessor suffix!
            const classDefUri = toCanonicalFileUri(classEntry.uri)
            const extraEditLocations: Location[] = []
            for (const { prefix, fnInfo } of findPropertyAccessors(classInfo, oldName)) {
                if (
                    fnInfo.functionScopeInfo == null ||
                    fnInfo.prototypeDeclaration != null ||
                    canonicalFileKey(getFunctionScopeUri(fnInfo.functionScopeInfo)) !== canonicalFileKey(classDefUri)
                ) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Property accessor "${prefix}${oldName}" does not have an exact inline declaration in the classdef file.`
                    }
                }
                const suffixRange = extractAccessorPropertySuffixRange(
                    sourceIndex,
                    fnInfo.functionScopeInfo.declarationNameId.range,
                    prefix,
                    oldName
                )
                if (suffixRange == null) {
                    return {
                        ok: false,
                        status: 'unsupported',
                        reason: `Could not verify exact suffix range for property accessor "${prefix}${oldName}".`
                    }
                }
                extraEditLocations.push({ uri: classDefUri, range: suffixRange })
            }

            return { ok: true, plannedRenames: [], extraEditLocations }
        }

        // ---- Case 5: Class methods (`static_method`, `private_static_method`, strictly-private `local_class` method) ----
        if (
            target.kind === 'static_method' ||
            target.kind === 'private_static_method' ||
            (target.kind === 'local_class' && target.memberKind === 'method')
        ) {
            const classEntry = this.fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
            const classCodeInfo = classEntry?.status === 'ok' ? classEntry.codeInfo : undefined
            const classInfo = classCodeInfo?.globalScopeInfo.classScope
            const classdefInfo = classInfo?.classdefInfo
            if (classEntry == null || classCodeInfo == null || classInfo == null || classdefInfo == null) {
                return { ok: false, status: 'partial', reason: 'Owning classdef file is not indexed.' }
            }

            const classDefUri = toCanonicalFileUri(classEntry.uri)
            const className = classdefInfo.declarationNameId.name
            const methodInfo = classInfo.functionScopes.get(oldName)
            if (methodInfo == null || methodInfo.functionScopeInfo == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `Method "${oldName}" implementation was not found on class "${className}".`
                }
            }

            const methodUri = getFunctionScopeUri(methodInfo.functionScopeInfo)
            if (methodUri.length === 0) {
                return { ok: false, status: 'partial', reason: `Could not resolve defining file URI for method "${oldName}".` }
            }
            const isExternalMethodFile = canonicalFileKey(methodUri) !== canonicalFileKey(classDefUri)

            if (!isExternalMethodFile) {
                return { ok: true, plannedRenames: [], extraEditLocations: [] }
            }

            // External `@Class/oldMethod.m`: MUST be prototyped in `Class.m` and have authoritative attributes!
            if (methodInfo.prototypeDeclaration == null) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${oldName}" has no prototype declaration in ${className}.m (default-public instance method).`
                }
            }

            const classNode = hierarchy?.getWorkspaceClass(target.canonicalClassDefKey)
            if (classNode == null) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `Could not verify authoritative method attributes for external method "${className}.${oldName}".`
                }
            }
            const methodAttrs = getWorkspaceMethodAttributes(classNode, methodInfo)
            if (methodAttrs.isStatic === 'unknown' || methodAttrs.isStrictlyPrivateAccess === 'unknown') {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `External @Class method "${className}.${oldName}" has undetermined Static/Access attributes.`
                }
            }
            if (
                (target.kind === 'static_method' || target.kind === 'private_static_method') &&
                !methodAttrs.isStatic
            ) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${className}.${oldName}" is not authoritatively Static.`
                }
            }
            if (target.kind === 'local_class' && !methodAttrs.isStrictlyPrivateAccess) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External @Class method "${className}.${oldName}" is not strictly private.`
                }
            }

            const methodFileBase = getFileBasenameWithoutExt(methodUri)
            if (methodFileBase == null || methodFileBase !== oldName) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: `External method name "${oldName}" does not match file basename "${methodFileBase ?? '<unknown>'}".`
                }
            }

            const methodFsPath = tryGetNormalizedFsPath(methodUri)
            if (methodFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${methodUri}` }
            }
            const methodCheck = await validateRenamePathNotSymlinkAndContained(methodFsPath, workspaceRootUris, 'file')
            if (!methodCheck.ok) {
                return { ok: false, status: 'unsupported', reason: methodCheck.reason }
            }

            const newMethodFsPath = joinNormalizedPath(path.dirname(methodFsPath), `${newName}.m`)
            const extraEditLocations: Location[] = [
                { uri: classDefUri, range: methodInfo.prototypeDeclaration.declarationNameId.range },
                { uri: methodUri, range: methodInfo.functionScopeInfo.declarationNameId.range }
            ]

            return {
                ok: true,
                plannedRenames: [{
                    oldUri: methodUri,
                    newUri: toCanonicalFileUri(newMethodFsPath),
                    oldFsPath: methodFsPath,
                    newFsPath: newMethodFsPath,
                    isDir: false
                }],
                extraEditLocations
            }
        }

        return {
            ok: false,
            status: 'unsupported',
            reason: `Target kind "${target.kind}" is not supported for rename.`
        }
    }

    /**
     * Groups all edit locations by canonical file URI, verifies EVERY single range matches
     * `oldName` verbatim in the current source text, checks strictly non-overlapping offsets,
     * and emits deterministic reverse-offset-sorted `TextDocumentEdit[]`.
     */
    private buildVerifiedTextDocumentEdits (
        locations: readonly Location[],
        oldName: string,
        newName: string,
        documentManager: TextDocuments<TextDocument>
    ):
        | { readonly ok: true, readonly textDocumentEdits: readonly TextDocumentEdit[] }
        | { readonly ok: false, readonly status: RefusalCode, readonly reason: string } {
        const grouped = new Map<string, { uri: string, ranges: Range[] }>()
        for (const loc of locations) {
            const canonUri = toCanonicalFileUri(loc.uri)
            const key = canonicalFileKey(canonUri)
            let bucket = grouped.get(key)
            if (bucket == null) {
                bucket = { uri: canonUri, ranges: [] }
                grouped.set(key, bucket)
            }
            bucket.ranges.push(loc.range)
        }

        const sortedKeys = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b))
        const textDocumentEdits: TextDocumentEdit[] = []

        for (const key of sortedKeys) {
            const bucket = grouped.get(key)
            if (bucket == null) {
                continue
            }
            const entry = this.fileInfoIndex.getEntryByCanonicalKey(key)
            const sourceIndex = getSourceIndexForEntry(entry, documentManager)
            if (sourceIndex == null) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `Source text is unavailable to verify rename edits in "${bucket.uri}".`
                }
            }

            const withOffsets: Array<{ range: Range, startOffset: number, endOffset: number }> = []
            for (const range of bucket.ranges) {
                const startOffset = sourceIndex.positionToOffset(range.start)
                const endOffset = sourceIndex.positionToOffset(range.end)
                if (startOffset < 0 || endOffset <= startOffset || endOffset > sourceIndex.text.length) {
                    return {
                        ok: false,
                        status: 'partial',
                        reason: `Out-of-bounds rename range at ${bucket.uri}:${range.start.line + 1}:${range.start.character + 1}.`
                    }
                }
                const actualText = sourceIndex.text.slice(startOffset, endOffset)
                if (actualText !== oldName) {
                    return {
                        ok: false,
                        status: 'partial',
                        reason: `Source text "${actualText}" at ${bucket.uri}:${range.start.line + 1}:${range.start.character + 1} did not match expected symbol "${oldName}" verbatim.`
                    }
                }
                withOffsets.push({ range, startOffset, endOffset })
            }

            // Sort reverse-offset (descending) so edits are unambiguous and strictly non-overlapping
            withOffsets.sort((a, b) => {
                if (b.startOffset !== a.startOffset) {
                    return b.startOffset - a.startOffset
                }
                return b.endOffset - a.endOffset
            })
            for (let i = 0; i < withOffsets.length - 1; i++) {
                if (withOffsets[i].startOffset < withOffsets[i + 1].endOffset) {
                    return {
                        ok: false,
                        status: 'partial',
                        reason: `Overlapping rename edit ranges detected in "${bucket.uri}".`
                    }
                }
            }

            const openDoc = findOpenDocumentByUri(documentManager, bucket.uri)
            textDocumentEdits.push({
                textDocument: {
                    uri: bucket.uri,
                    version: openDoc?.version ?? null
                },
                edits: withOffsets.map(w => TextEdit.replace(w.range, newName))
            })
        }

        return { ok: true, textDocumentEdits }
    }
}

export default RenameSymbolProvider
