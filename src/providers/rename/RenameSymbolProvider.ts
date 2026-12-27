// Copyright 2025 - 2026 The MathWorks, Inc.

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
    NamedRange
} from '../../indexing/FileInfoIndex'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import { RequestType, findSelectedIdentifierComponent, reportTelemetry } from '../../indexing/SymbolSearchService'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import Indexer from '../../indexing/Indexer'
import type PackagedCodeReader from '../../indexing/PackagedCode'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from '../navigation/PathResolver'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs } from '../../lifecycle/ConfigurationManager'
import ClientCapabilitiesManager from '../../lifecycle/ClientCapabilitiesManager'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadataProvider
} from '../../indexing/ClassHierarchyIndex'
import { ConsistencyInvalidatedError } from '../../indexing/MatlabNavigationSession'
import { RecordedReferenceOccurrence } from '../../indexing/ReferenceOccurrences'
import {
    analyzeMutation,
    MutationAnalysis,
    MutationReasonCode,
    refuse,
    RefusalCode,
    RenameDraft,
    RenameRefusal
} from '../../refactoring/MutationAnalysis'
import {
    AnalyzedReferenceAttempt,
    CrossFileReferencesDependencies,
    partialReferenceReason,
    resolveTargetDescriptor,
    TargetDescriptor
} from '../../indexing/CrossFileReferenceEngine'
import { captureWorkspaceAnalysisSnapshot } from '../../indexing/WorkspaceAnalysisSnapshot'
import {
    hasUtf8Bom,
    isPositionWithinRange,
    lspPositionToAnalysisPosition,
    shiftLineZeroRangeForBom,
    shiftWorkspaceEditForOpenBom
} from '../../utils/PositionUtils'
import {
    extractAccessorPropertySuffixRange,
    findOpenDocumentByUri,
    getScopeUri,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { evaluateMatlabContractGuards } from '../../refactoring/MatlabContractGuards'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import {
    PlannedResourceRename,
    RenameCollisionInfo,
    validateMatlabRename
} from '../../refactoring/MatlabRenameValidator'
import MutationPathPolicy from '../../refactoring/MutationPathPolicy'
import MutationLayoutResolver from '../../refactoring/MutationLayoutResolver'
import { RenameEditSet } from '../../refactoring/RenameEditSet'
import { relativeFileListSites } from '../../refactoring/RelativeFileList'
import { collectSitesToReview } from '../../refactoring/UnresolvedReferenceReview'
import {
    canonicalFileKey,
    hasPrivateFolderSegment,
    joinNormalizedPath,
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
    readonly packagedCode: Pick<PackagedCodeReader, 'findMentions'>
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly workspaceIndexTimeoutMs?: number
}

const MAX_SNAPSHOT_ATTEMPTS = 2

function rejectRename (
    code: RefusalCode,
    reasonCode: MutationReasonCode,
    reason: string,
    collisions: readonly RenameCollisionInfo[] = [],
    blockingSites: readonly RecordedReferenceOccurrence[] = []
): RenameRefusal {
    return { ...refuse(code, reasonCode, reason), collisions, blockingSites }
}

function refuseIncompleteReferences (
    { coverage }: AnalyzedReferenceAttempt,
    blockingSites: readonly RecordedReferenceOccurrence[] = []
): RenameRefusal {
    return { ...refuse('partial', 'references_incomplete', partialReferenceReason(coverage), coverage), collisions: [], blockingSites }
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
        case 'test_method':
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

        const hasBom = hasUtf8Bom(textDocument)
        const analysisPosition = lspPositionToAnalysisPosition(params.position, hasBom)
        if (analysisPosition == null) {
            return null
        }

        await this.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)

        const selectedIdentifierComponent: NamedRange | null = findSelectedIdentifierComponent(
            textDocument.uri, analysisPosition, this.fileInfoIndex, documentManager, RequestType.RenameSymbol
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
        if (await deps.renameEnvProvider.getEnvironmentInfo() == null) {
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
            workspaceIndexTimeoutMs: resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, config.workspaceIndexTimeoutMs)
        }

        const target = await resolveTargetDescriptor(canonicalUri, analysisPosition, refDeps)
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
                // getState() returns a private snapshot, so extend it without another workspace-sized copy.
                const candidateKeys = wsState.eligibleFileKeys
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

        return {
            range: shiftLineZeroRangeForBom(selectedIdentifierComponent.range, hasBom),
            placeholder: selectedIdentifierComponent.name
        }
    }

    /** Standard editor rename returns an edit without registering a mutation plan. */
    async handleRenameRequest (
        params: RenameParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<WorkspaceEdit | null> {
        if (!ClientCapabilitiesManager.hasWorkspaceEditDocumentChanges()) {
            throw new ResponseError(ErrorCodes.InvalidRequest, 'MATLAB rename requires workspace.workspaceEdit.documentChanges.')
        }
        const textDocument = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        if (textDocument == null) {
            reportTelemetry(RequestType.RenameSymbol, 'No document')
            return null
        }

        // Keep the original cursor tied to one open document across connection, indexing and retries.
        // Check version, text, and lastClosedGeneration rather than raw entry.generation so on-demand
        // MATLAB startup re-indexing an unchanged open buffer does not trigger a false ContentModified.
        const version = textDocument.version
        const initialText = textDocument.getText()
        const initialLastClosedGeneration = this.fileInfoIndex.getEntry(textDocument.uri)?.lastClosedGeneration
        const verifyTarget = (): void => {
            const liveDoc = findOpenDocumentByUri(documentManager, textDocument.uri)
            const liveEntry = this.fileInfoIndex.getEntry(textDocument.uri)
            if (
                liveDoc !== textDocument ||
                textDocument.version !== version ||
                textDocument.getText() !== initialText ||
                liveEntry?.lastClosedGeneration !== initialLastClosedGeneration
            ) {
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

        const hasBom = hasUtf8Bom(textDocument)
        const analysisPosition = lspPositionToAnalysisPosition(params.position, hasBom)
        if (analysisPosition == null) {
            throw new ResponseError(ErrorCodes.InvalidRequest, 'Cannot rename at the leading UTF-8 BOM position.')
        }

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
                }, documentManager, toCanonicalFileUri(textDocument.uri), analysisPosition, 'rename')
                if (analysis.outcome === 'refused') {
                    throw new ResponseError(ErrorCodes.InvalidRequest, analysis.reason)
                }
                const draft = await this.planRename(analysis, params.newName)
                analysis.checkCurrent()
                // a standard response cannot name the places which need a check
                planned = draft.outcome === 'draft' && draft.sitesToReview.length > 0 && analysis.attempt.coverage.status !== 'complete'
                    ? refuseIncompleteReferences(analysis.attempt)
                    : draft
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

        if (planned.hasResourceOperations && !ClientCapabilitiesManager.hasWorkspaceEditResourceOperation('rename')) {
            throw new ResponseError(
                ErrorCodes.InvalidRequest,
                'Renaming this MATLAB symbol requires file or folder rename support in workspace.workspaceEdit.resourceOperations.'
            )
        }
        return shiftWorkspaceEditForOpenBom(planned.workspaceEdit, documentManager)
    }

    async planRename (analysis: MutationAnalysis, newName: string): Promise<RenameDraft | RenameRefusal> {
        const { canonicalUri, position, documentManager, attempt, hierarchy, environment, eligibleWorkspaceKeys } = analysis
        const { target } = attempt

        // Keep confirmed string/script dispatch sites separate from name collisions.
        const renameProjection = attempt.occurrences.toRenameProjection()
        const renameBlockers = renameProjection.kind === 'blocked' ? renameProjection.blockers : []
        const workspaceKeys = attempt.effectiveEligibleKeys ?? eligibleWorkspaceKeys
        const sitesToReview = collectSitesToReview(attempt, { fileInfoIndex: this.fileInfoIndex, documentManager, workspaceKeys })
        if (sitesToReview == null) {
            return refuseIncompleteReferences(attempt, renameBlockers)
        }
        if (renameProjection.kind === 'blocked') {
            const first = renameProjection.blockers[0]
            const message = first.role === 'string_dispatch'
                ? `Literal string-dispatch reference (${first.expression}) cannot be safely renamed automatically.`
                : first.role === 'run_script'
                    ? `Resolved script execution (${first.expression}) references this file by path and cannot be safely renamed automatically.`
                    : `"${path.basename(tryGetNormalizedFsPath(first.location.uri) ?? first.location.uri)}" uses this symbol, and apps and live scripts cannot be edited automatically.`
            return rejectRename('rejected', 'blocking_references', message, [], renameProjection.blockers)
        }

        const oldName = extractTargetOldName(target)
        if (oldName == null) {
            return rejectRename('unsupported', 'unsupported_target', 'Could not determine the current identifier name for the selected symbol.')
        }

        if (newName === oldName) {
            return rejectRename('rejected', 'same_name', `New name "${newName}" is identical to the current symbol name.`)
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
            return rejectRename(guard.status, guard.reasonCode, guard.reason)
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
            return rejectRename(layoutOutcome.status, layoutOutcome.reasonCode ?? 'unsupported_layout', layoutOutcome.reason)
        }

        // Combine, deduplicate, and verify EVERY edited location's source text verbatim against `oldName`
        const layoutSites = [...layoutOutcome.extraEditLocations]
        if (target.kind === 'public_function' && layoutOutcome.plannedRenames.length > 0) {
            for (const key of workspaceKeys) {
                const entry = this.fileInfoIndex.getEntryByCanonicalKey(key)
                if (entry?.codeInfo == null) continue
                const source = SourceIndex.forOpenDocumentEntry(entry, documentManager)
                if (source != null) {
                    layoutSites.push(...relativeFileListSites(entry.codeInfo, source, oldName, target.canonicalDefKey))
                }
            }
        }
        const editSet = new RenameEditSet(renameProjection.occurrences, layoutSites)
        if (editSet.count === 0) {
            return rejectRename('unsupported', 'no_occurrences', `No editable occurrences found for symbol "${oldName}".`)
        }

        const editsBuild = this.buildVerifiedTextDocumentEdits(editSet, oldName, newName, documentManager)
        if (!editsBuild.ok) {
            return rejectRename(editsBuild.status, 'edit_unverified', editsBuild.reason)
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
            edits: editSet,
            fileInfoIndex: this.fileInfoIndex,
            documentManager,
            hierarchy,
            eligibleWorkspaceKeys: workspaceKeys,
            envInfo: environment,
            renameEnvProvider: this.crossFileDeps.renameEnvProvider
        })
        if (!validation.ok) {
            const reasonCode = validation.reasonCode ??
                ((validation.collisions?.length ?? 0) > 0 ? 'rename_collision' : 'validation_incomplete')
            return rejectRename(validation.status, reasonCode, validation.reason, validation.collisions, renameBlockers)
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
        const summary = `Rename ${oldName} to ${newName} (${editSet.count} edit(s) across ${fileCount} file(s)${renameSuffix})`

        return {
            outcome: 'draft',
            operation: 'rename',
            newName,
            workspaceEdit,
            summary,
            hasResourceOperations,
            sitesToReview: sitesToReview.filter(site =>
                editSet.getFile(canonicalFileKey(site.uri))?.edits.some(edit =>
                    isPositionWithinRange(edit.location.range.start, site.range)) !== true),
            ...(validation.expectedAbsentPath != null ? { expectedAbsentPath: validation.expectedAbsentPath } : {})
        }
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
            readonly reasonCode?: 'symbolic_link' | 'workspace_root_conflict'
        }
        > {
        const deps = this.crossFileDeps
        const pathPolicy = new MutationPathPolicy(deps.workspaceIndexer.getWorkspaceFolderUris(), 'rename')
        const layoutResolver = new MutationLayoutResolver(this.fileInfoIndex, documentManager, hierarchy)

        // ---- Case 1: File-local targets (`local_file`) ----
        if (target.kind === 'local_file') {
            return { ok: true, plannedRenames: [], extraEditLocations: [] }
        }

        // ---- Case 2: Public function (`public_function`) ----
        if (target.kind === 'public_function') {
            const defUri = toCanonicalFileUri(target.defUri)
            if (hasPrivateFolderSegment(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Renaming private/ folder functions is not supported.' }
            }
            const layout = layoutResolver.resolveStandaloneFunction(target)
            if (!layout.ok) {
                return layout
            }
            const { defFsPath } = layout
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const pathCheck = await pathPolicy.checkPath(defFsPath, 'file')
            if (!pathCheck.ok) {
                return { ok: false, status: 'unsupported', reason: pathCheck.reason, reasonCode: pathCheck.reasonCode }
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
            if (hasPrivateFolderSegment(defUri)) {
                return { ok: false, status: 'unsupported', reason: 'Renaming classes inside private/ folders is not supported.' }
            }
            const layout = layoutResolver.resolveClass(target, 'rename')
            if (!layout.ok) {
                return layout
            }
            const { classInfo, defFsPath, isClassFolder, parentFolder } = layout
            if (defFsPath == null) {
                return { ok: false, status: 'partial', reason: `Cannot resolve filesystem path for ${defUri}` }
            }
            const fileCheck = await pathPolicy.checkPath(defFsPath, 'file')
            if (!fileCheck.ok) {
                return { ok: false, status: 'unsupported', reason: fileCheck.reason, reasonCode: fileCheck.reasonCode }
            }

            // Ensure any constructor lives inside the classdef file (standard new-style MATLAB classdef)
            const extraEditLocations: Location[] = []
            const ctorInfo = classInfo.functionScopes.get(oldName)
            if (ctorInfo != null) {
                if (
                    ctorInfo.functionScopeInfo == null ||
                    canonicalFileKey(toCanonicalFileUri(getScopeUri(ctorInfo.functionScopeInfo))) !== canonicalFileKey(defUri)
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
            const folderCheck = await pathPolicy.checkPath(classFolderFsPath, 'directory')
            if (!folderCheck.ok) {
                return { ok: false, status: 'unsupported', reason: folderCheck.reason, reasonCode: folderCheck.reasonCode }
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
            const layout = layoutResolver.resolveProperty(target, 'rename')
            if (!layout.ok) {
                return layout
            }
            const { classDefUri, sourceIndex } = layout

            // Atomically rename any inline `get.<oldName>` / `set.<oldName>` accessor suffix!
            const extraEditLocations: Location[] = []
            for (const { prefix, fnInfo } of layout.accessors) {
                if (
                    fnInfo.functionScopeInfo == null ||
                    fnInfo.prototypeDeclaration != null ||
                    canonicalFileKey(toCanonicalFileUri(getScopeUri(fnInfo.functionScopeInfo))) !== canonicalFileKey(classDefUri)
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
            const layout = layoutResolver.resolveMethod(target)
            if (!layout.ok) {
                return layout
            }
            if (hasPrivateFolderSegment(layout.classDefUri)) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: 'Renaming methods of classes inside private/ folders is not supported.'
                }
            }
            if (layout.kind === 'inline') {
                return { ok: true, plannedRenames: [], extraEditLocations: [] }
            }
            const { classDefUri, methodUri, methodScope, prototypeDeclaration } = layout
            if (hasPrivateFolderSegment(methodUri)) {
                return {
                    ok: false,
                    status: 'unsupported',
                    reason: 'Renaming external methods inside private/ folders is not supported.'
                }
            }

            const methodFileBase = FileNameUtils.getFileBasenameWithoutExt(methodUri)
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
            const methodCheck = await pathPolicy.checkPath(methodFsPath, 'file')
            if (!methodCheck.ok) {
                return { ok: false, status: 'unsupported', reason: methodCheck.reason, reasonCode: methodCheck.reasonCode }
            }

            const newMethodFsPath = joinNormalizedPath(path.dirname(methodFsPath), `${newName}.m`)
            const extraEditLocations: Location[] = [
                { uri: classDefUri, range: prototypeDeclaration.declarationNameId.range },
                { uri: methodUri, range: methodScope.declarationNameId.range }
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
        editSet: RenameEditSet,
        oldName: string,
        newName: string,
        documentManager: TextDocuments<TextDocument>
    ):
        | { readonly ok: true, readonly textDocumentEdits: readonly TextDocumentEdit[] }
        | { readonly ok: false, readonly status: RefusalCode, readonly reason: string } {
        const sortedKeys = editSet.fileGroups.map(group => group.fileKey).sort((a, b) => a.localeCompare(b))
        const textDocumentEdits: TextDocumentEdit[] = []

        for (const key of sortedKeys) {
            const bucket = editSet.getFile(key)
            if (bucket == null) {
                continue
            }
            const entry = this.fileInfoIndex.getEntryByCanonicalKey(key)
            const sourceIndex = SourceIndex.forOpenDocumentEntry(entry, documentManager)
            if (sourceIndex == null) {
                return {
                    ok: false,
                    status: 'partial',
                    reason: `Source text is unavailable to verify rename edits in "${bucket.uri}".`
                }
            }

            const withOffsets: Array<{ range: Range, startOffset: number, endOffset: number }> = []
            for (const edit of bucket.edits) {
                const range = edit.location.range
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
