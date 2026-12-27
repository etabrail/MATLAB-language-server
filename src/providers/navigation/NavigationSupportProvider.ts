// Copyright 2022 - 2025 The MathWorks, Inc.

import {
    CancellationToken,
    DefinitionParams,
    DocumentSymbol,
    ErrorCodes,
    HoverParams,
    Location,
    LSPErrorCodes,
    Range,
    ReferenceParams,
    ResponseError,
    SymbolInformation,
    SymbolKind,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FunctionContainer, MatlabClassdefInfo, MatlabClassInfo, MatlabCodeInfo, MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
} from '../../indexing/FileInfoIndex'
import { MatlabConnection } from '../../lifecycle/MatlabCommunicationManager'
import LifecycleNotificationHelper from '../../lifecycle/LifecycleNotificationHelper'
import { ActionErrorConditions } from '../../logging/TelemetryUtils'
import Logger from '../../logging/Logger'
import { RequestType, reportTelemetry } from '../../indexing/SymbolSearchService'
import { findCrossFileReferences } from '../../indexing/CrossFileReferenceEngine'
import type { ReferencesWithStatusResult } from '../../indexing/ReferenceSearchTypes'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import Indexer from '../../indexing/Indexer'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import { CURRENT_MIN_RELEASE } from '../../utils/DeprecationUtils'
import NotificationService, { Notification } from '../../notifications/NotificationService'
import { findOpenDocumentByUri, parseEventDeclarations, SourceIndex } from '../../indexing/MatlabSourceRecovery'
import { createHierarchicalDocumentSymbols } from '../../indexing/MatlabSymbolTree'
import { canonicalFileKey, normalizeMatlabSourceText } from '../../utils/CanonicalUriUtils'
import {
    hasUtf8Bom,
    lspPositionToAnalysisPosition,
    shiftDocumentSymbolsForBom,
    shiftLocationsForOpenBom,
    shiftSymbolInformationsForBom
} from '../../utils/PositionUtils'
import { DocumentUri } from 'vscode-languageserver-types'
import type { DefinitionWithStatusResult } from './DefinitionResults'
import DefinitionProvider from './DefinitionProvider'
import { DefinitionSessions } from './DefinitionSessions'
import {
    DefinitionV6Result,
    OutgoingResult,
    parseDefinitionV6Params,
    parseOutgoingParams,
    parseReferencesParams,
    ReferencesResult
} from './MatlabNavigationProtocol'
import MatlabNavigationSession, { BoundAnalysisOptions } from '../../indexing/MatlabNavigationSession'

class NavigationSupportProvider {
    private static readonly DOCUMENT_SYMBOL_MATLAB_WAIT_MS = 30_000

    private readonly definitionProvider: DefinitionProvider
    private readonly navigationSession: MatlabNavigationSession

    constructor (
        protected matlabLifecycleManager: MatlabLifecycleManager,
        protected fileInfoIndex: FileInfoIndex,
        protected indexer: Indexer,
        protected documentIndexer: DocumentIndexer,
        protected pathResolver: PathResolver,
        protected workspaceIndexer?: WorkspaceIndexer,
        protected pathSynchronizer?: PathSynchronizer,
        protected externalClassMetadataProvider?: ExternalClassMetadataProvider,
        protected renameEnvProvider?: RenameEnvironmentProvider
    ) {
        const navDeps = {
            matlabLifecycleManager,
            fileInfoIndex,
            indexer,
            documentIndexer,
            pathResolver,
            workspaceIndexer,
            pathSynchronizer,
            externalMetadataProvider: externalClassMetadataProvider,
            renameEnvProvider
        }
        const definitions = new DefinitionSessions(navDeps)
        this.definitionProvider = new DefinitionProvider(matlabLifecycleManager, definitions)
        this.navigationSession = new MatlabNavigationSession(navDeps, definitions)
    }

    /**
     * Handles standard LSP `textDocument/definition` requests via Wave 7 semantic resolution,
     * preserving graceful empty-array behavior when MATLAB or the document is unavailable.
     */
    async handleDefinitionRequest (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        return await this.definitionProvider.handleDefinitionRequest(params, documentManager)
    }

    /**
     * Handles custom `matlab/definitionWithStatus` requests returning
     * source-backed navigation entities and committed source evidence.
     */
    async handleDefinitionWithStatusRequest (
        params: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<DefinitionV6Result> {
        return await this.navigationSession.resolveDefinitionV6(parseDefinitionV6Params(params), documentManager, options)
    }

    /**
     * Resolves definition status for passive `textDocument/hover` requests without
     * launching MATLAB or waiting on an in-progress startup.
     */
    async resolveDefinitionForHover (
        params: HoverParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult | null> {
        return await this.definitionProvider.resolveDefinitionForHover(params, documentManager)
    }

    /**
     * Handles custom `matlab/resolveOutgoingCalls` requests returning
     * source-verified per-site outgoing calls, entities, and committed source records.
     */
    async handleResolveOutgoingCallsRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<OutgoingResult> {
        const params = parseOutgoingParams(rawParams)
        return await this.navigationSession.resolveOutgoingCalls(params, documentManager, options)
    }

    /**
     * Handles custom `matlab/referencesWithStatus` requests returning
     * reference sites grouped by committed revision and their physical owners.
     */
    async handleReferencesWithStatusRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<ReferencesResult> {
        const params = parseReferencesParams(rawParams)
        return await this.navigationSession.resolveReferences(params, documentManager, options)
    }

    /**
     * Return null when the editor position does not select a reference target.
     */
    async resolveReferencesStatusForStandardLsp (
        params: ReferenceParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<ReferencesWithStatusResult | null> {
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            reportTelemetry(RequestType.References, ActionErrorConditions.MatlabUnavailable)
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        if (this.workspaceIndexer == null || this.pathSynchronizer == null) {
            throw new ResponseError(
                ErrorCodes.InternalError,
                'Workspace cross-file indexing services are not initialized.'
            )
        }

        const missingReleaseEnv = this.renameEnvProvider != null &&
            await this.renameEnvProvider.getEnvironmentInfo() == null

        const openDoc = findOpenDocumentByUri(documentManager, params.textDocument.uri)
        const analysisPos = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(openDoc))
        if (analysisPos == null) {
            return null
        }

        const result = await findCrossFileReferences(
            params.textDocument.uri,
            analysisPos,
            params.context?.includeDeclaration ?? true,
            {
                fileInfoIndex: this.fileInfoIndex,
                documentManager,
                documentIndexer: this.documentIndexer,
                workspaceIndexer: this.workspaceIndexer,
                pathSynchronizer: this.pathSynchronizer,
                pathResolver: this.pathResolver,
                indexer: this.indexer,
                requestType: RequestType.References,
                externalMetadataProvider: this.externalClassMetadataProvider
            }
        )

        if (missingReleaseEnv && result?.status === 'complete') {
            return {
                ...result,
                locations: shiftLocationsForOpenBom(result.locations, documentManager),
                status: 'partial',
                reason: `The MATLAB release is unknown or older than ${CURRENT_MIN_RELEASE}; import precedence could not be verified as complete.`
            }
        }
        return result != null
            ? {
                    ...result,
                    locations: shiftLocationsForOpenBom(result.locations, documentManager)
                }
            : null
    }

    /**
     * Handles standard LSP `textDocument/references` requests using cross-file search,
     * throwing ResponseError on hard failures and logging a clear warning when completeness
     * status is `partial` or `unsupported` (since standard LSP has no status channel).
     */
    async handleReferencesRequest (
        params: ReferenceParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<Location[]> {
        const result = await this.resolveReferencesStatusForStandardLsp(params, documentManager)
        if (result == null) return []
        if (result.status === 'partial' || result.status === 'unsupported') {
            Logger.warn(
                `textDocument/references returned ${result.status} results` +
                (result.reason != null ? `: ${result.reason}` : '')
            )
        }
        return result.locations
    }

    /**
     * Backward-compatible dispatcher delegating to dedicated definition or reference handlers.
     */
    async handleDefOrRefRequest (
        params: DefinitionParams | ReferenceParams,
        documentManager: TextDocuments<TextDocument>,
        requestType: RequestType
    ): Promise<Location[]> {
        if (requestType === RequestType.Definition) {
            return await this.handleDefinitionRequest(params, documentManager)
        }
        return await this.handleReferencesRequest(params as ReferenceParams, documentManager)
    }

    /**
     *
     * @param uri The URI of the document
     * @param documentManager The text document manager
     * @param requestType The type of request
     * @param hierarchicalDocumentSymbolSupport Whether the client supports hierarchical document symbols
     * @returns Array of symbols found in the document
     */
    handleDocumentSymbol (uri: DocumentUri, documentManager: TextDocuments<TextDocument>, requestType: RequestType): Promise<SymbolInformation[]>
    handleDocumentSymbol (
        uri: DocumentUri, documentManager: TextDocuments<TextDocument>, requestType: RequestType,
        hierarchicalDocumentSymbolSupport: boolean,
        cancellationToken?: CancellationToken
    ): Promise<SymbolInformation[] | DocumentSymbol[]>
    async handleDocumentSymbol (
        uri: DocumentUri, documentManager: TextDocuments<TextDocument>, requestType: RequestType,
        hierarchicalDocumentSymbolSupport = false,
        cancellationToken?: CancellationToken
    ): Promise<SymbolInformation[] | DocumentSymbol[]> {
        const isCancelled = (): boolean => cancellationToken?.isCancellationRequested === true
        if (isCancelled()) {
            return []
        }

        // Get or wait for the MATLAB connection to handle files opened before MATLAB is ready.
        // We do not want to trigger MATLAB to launch due to the frequency of this callback.
        // However, simply returning [] in this case could cause a delay between MATLAB started
        // and the symbols being identified.
        let matlabConnection: MatlabConnection | null
        if (this.matlabLifecycleManager.isMatlabConnected()) {
            matlabConnection = await this.matlabLifecycleManager.getMatlabConnection()
        } else {
            matlabConnection = await new Promise<MatlabConnection | null>(resolve => {
                let settled = false
                let cancelDisposable: { dispose: () => void } | undefined
                const finish = (connection: MatlabConnection | null): void => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    cancelDisposable?.dispose()
                    this.matlabLifecycleManager.eventEmitter.removeListener('connected', resolveCurrentConnection)
                    this.matlabLifecycleManager.eventEmitter.removeListener('disconnected', onDisconnected)
                    resolve(connection)
                }
                const resolveCurrentConnection = (): void => {
                    void this.matlabLifecycleManager.getMatlabConnection().then(finish, () => { finish(null) })
                }
                const onDisconnected = (): void => { finish(null) }
                const timer = setTimeout(() => {
                    Logger.warn(`Timed out waiting for MATLAB to compute document symbols for ${uri}`)
                    finish(null)
                }, NavigationSupportProvider.DOCUMENT_SYMBOL_MATLAB_WAIT_MS)
                timer.unref?.()

                if (cancellationToken != null) {
                    cancelDisposable = cancellationToken.onCancellationRequested(() => {
                        finish(null)
                    })
                    if (isCancelled()) {
                        finish(null)
                        return
                    }
                }

                this.matlabLifecycleManager.eventEmitter.once('connected', resolveCurrentConnection)
                this.matlabLifecycleManager.eventEmitter.once('disconnected', onDisconnected)
                // Startup may have begun between the isMatlabConnected() check and listener registration
                if (this.matlabLifecycleManager.isMatlabConnected()) {
                    resolveCurrentConnection()
                }
            })
        }

        if (isCancelled()) {
            return []
        }

        if (matlabConnection == null) {
            reportTelemetry(requestType, ActionErrorConditions.MatlabUnavailable)
            return []
        }

        const textDocument = findOpenDocumentByUri(documentManager, uri)

        if (textDocument == null) {
            reportTelemetry(requestType, 'No document')
            return []
        }

        await this.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)

        const codeInfo = this.fileInfoIndex.getCodeInfo(uri)
        if (codeInfo == null) {
            reportTelemetry(requestType, 'No code data')
            return []
        }

        this._sendSectionRangesForHighlighting(codeInfo, uri)

        const entry = this.fileInfoIndex.getEntry(uri)
        const sourceText = entry?.normalizedSourceText ?? normalizeMatlabSourceText(textDocument.getText())
        const sourceIndex = sourceText.length > 0
            ? SourceIndex.forNormalizedText(entry ?? codeInfo, sourceText)
            : null

        const hasBom = hasUtf8Bom(textDocument)
        if (hierarchicalDocumentSymbolSupport) {
            return shiftDocumentSymbolsForBom(this._createHierarchicalDocumentSymbols(codeInfo, sourceIndex), hasBom)
        }

        // Result symbols in document
        const result: SymbolInformation[] = []

        /**
         * Push symbol info to result set
         */
        function pushSymbol (name: string, kind: SymbolKind, symbolRange: Range): void {
            result.push(SymbolInformation.create(name, kind, symbolRange, uri))
        }

        const classdef: MatlabClassdefInfo | undefined = codeInfo.globalScopeInfo.classScope?.classdefInfo
        if (classdef != null) {
            pushSymbol(classdef.declarationNameId.name, SymbolKind.Class, classdef.range)

            const classInfo = classdef.classInfo

            classInfo.enumerations.forEach(enumInfo => pushSymbol(enumInfo.name, SymbolKind.EnumMember, enumInfo.range))
            classInfo.properties.forEach(propInfo => pushSymbol(propInfo.name, SymbolKind.Property, propInfo.range))
            if (sourceIndex != null && classdef.eventsBlocks.length > 0) {
                parseEventDeclarations(sourceIndex, classdef).forEach(eventInfo => {
                    pushSymbol(eventInfo.name, SymbolKind.Event, eventInfo.range)
                })
            }
            classdef.methodsBlocks.forEach(blockInfo => pushSymbol(blockInfo.name, SymbolKind.Method, blockInfo.range))
            classdef.enumerationsBlocks.forEach(blockInfo => pushSymbol(blockInfo.name, SymbolKind.EnumMember, blockInfo.range))
            classdef.propertiesBlocks.forEach(blockInfo => pushSymbol(blockInfo.name, SymbolKind.Property, blockInfo.range))

            const fileKey = canonicalFileKey(codeInfo.uri)
            classInfo.functionScopes.forEach(functionInfo => {
                const proto = functionInfo.prototypeDeclaration
                if (
                    proto != null &&
                    canonicalFileKey(proto.uri) === fileKey &&
                    (functionInfo.functionScopeInfo == null || functionInfo.functionScopeInfo.parentScope !== classdef)
                ) {
                    pushSymbol(proto.declarationNameId.name, SymbolKind.Method, proto.range)
                }
            })
        }

        this._getAllFunctionScopesInFile(codeInfo).forEach(functionScopeInfo => pushSymbol(
            functionScopeInfo.declarationNameId.name,
            functionScopeInfo.functionInfo.isMethod ? SymbolKind.Method : SymbolKind.Function,
            functionScopeInfo.range
        ))

        codeInfo.sections.forEach(sectionInfo => {
            if (sectionInfo.isExplicit) {
                pushSymbol(sectionInfo.name, SymbolKind.Module, sectionInfo.range)
            }
        })

        return shiftSymbolInformationsForBom(result, hasBom)
    }

    private _createHierarchicalDocumentSymbols (codeInfo: MatlabCodeInfo, sourceIndex: SourceIndex | null = null): DocumentSymbol[] {
        return createHierarchicalDocumentSymbols(codeInfo, sourceIndex)
    }

    private _getAllFunctionScopesInFile (codeInfo: MatlabCodeInfo): MatlabFunctionScopeInfo[] {
        const functionScopes: MatlabFunctionScopeInfo[] = []
        this._getAllFunctionScopesInFileAcc(codeInfo.globalScopeInfo, functionScopes)
        return functionScopes
    }

    private _getAllFunctionScopesInFileAcc (scope: FunctionContainer, functionScopes: MatlabFunctionScopeInfo[]): void {
        if (scope instanceof MatlabGlobalScopeInfo && scope.classScope != null) {
            this._getAllFunctionScopesInFileAcc(scope.classScope, functionScopes)
        }

        for (const functionInfo of scope.functionScopes.values()) {
            const functionScopeInfo = functionInfo.functionScopeInfo
            if (
                functionScopeInfo != null &&
                (!(scope instanceof MatlabClassInfo) || functionScopeInfo.parentScope instanceof MatlabClassdefInfo)
            ) {
                functionScopes.push(functionScopeInfo)
                this._getAllFunctionScopesInFileAcc(functionScopeInfo, functionScopes)
            }
        }
    }

    private _sendSectionRangesForHighlighting (codeInfo: MatlabCodeInfo, uri: string): void {
        const sectionRanges = codeInfo.sections.map(sectionData => (
            { range: sectionData.range, isExplicit: sectionData.isExplicit }
        ))
        NotificationService.sendNotification(Notification.MatlabSections, { uri, sectionRanges })
    }
}

export default NavigationSupportProvider
