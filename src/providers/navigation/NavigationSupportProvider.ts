// Copyright 2022 - 2025 The MathWorks, Inc.

import {
    DefinitionParams,
    DocumentSymbol,
    ErrorCodes,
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
import {
    findCrossFileReferences,
    ReferencesWithStatusResult
} from '../../indexing/CrossFileReferenceEngine'
import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import Indexer from '../../indexing/Indexer'
import DocumentIndexer from '../../indexing/DocumentIndexer'
import WorkspaceIndexer from '../../indexing/WorkspaceIndexer'
import PathSynchronizer from '../../lifecycle/PathSynchronizer'
import PathResolver from './PathResolver'
import { ExternalClassMetadataProvider } from '../../indexing/ClassHierarchyIndex'
import { RenameEnvironmentProvider } from '../../refactoring/MatlabRenameEnvironmentService'
import NotificationService, { Notification } from '../../notifications/NotificationService'
import { parseEventDeclarations, SourceIndex } from '../../indexing/MatlabSourceRecovery'
import { canonicalFileKey, normalizeMatlabSourceText } from '../../utils/CanonicalUriUtils'
import { DocumentUri } from 'vscode-languageserver-types'
import DefinitionProvider, { DefinitionWithStatusResult } from './DefinitionProvider'

class NavigationSupportProvider {
    private readonly definitionProvider: DefinitionProvider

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
        this.definitionProvider = new DefinitionProvider({
            matlabLifecycleManager,
            fileInfoIndex,
            indexer,
            documentIndexer,
            pathResolver,
            workspaceIndexer,
            pathSynchronizer,
            externalMetadataProvider: externalClassMetadataProvider,
            renameEnvProvider
        })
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
     * Handles custom `matlab/definitionWithStatus` requests returning structured resolution
     * status (`resolved | external | ambiguous | unsupported | not_found`) and external metadata.
     */
    async handleDefinitionWithStatusRequest (
        params: DefinitionParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<DefinitionWithStatusResult> {
        return await this.definitionProvider.handleDefinitionWithStatusRequest(params, documentManager)
    }

    /**
     * Handles custom `matlab/referencesWithStatus` requests returning tri-state
     * completeness metadata (`complete | partial | unsupported`).
     * Hard failures (MVM unavailable, indexing failed/disabled/timeout, target parse
     * failure, PathResolver error, repeated mid-query mutation) throw LSP ResponseError.
     */
    async handleReferencesWithStatusRequest (
        params: ReferenceParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<ReferencesWithStatusResult> {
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

        let inheritNestedImports = true
        let missingReleaseEnv = false
        if (this.renameEnvProvider != null) {
            const envInfo = await this.renameEnvProvider.getEnvironmentInfo()
            if (envInfo != null) {
                inheritNestedImports = envInfo.isR2019bOrLater
            } else {
                missingReleaseEnv = true
            }
        }

        const result = await findCrossFileReferences(
            params.textDocument.uri,
            params.position,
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
                externalMetadataProvider: this.externalClassMetadataProvider,
                inheritNestedImports
            }
        )

        if (missingReleaseEnv && result.status === 'complete') {
            return {
                ...result,
                status: 'partial',
                reason: 'Could not determine MATLAB release information from MVM; release-aware import precedence could not be verified as complete.'
            }
        }
        return result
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
        const result = await this.handleReferencesWithStatusRequest(params, documentManager)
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
        hierarchicalDocumentSymbolSupport: boolean
    ): Promise<SymbolInformation[] | DocumentSymbol[]>
    async handleDocumentSymbol (
        uri: DocumentUri, documentManager: TextDocuments<TextDocument>, requestType: RequestType,
        hierarchicalDocumentSymbolSupport = false
    ): Promise<SymbolInformation[] | DocumentSymbol[]> {
        // Get or wait for the MATLAB connection to handle files opened before MATLAB is ready.
        // We do not want to trigger MATLAB to launch due to the frequency of this callback.
        // However, simply returning [] in this case could cause a delay between MATLAB started
        // and the symbols being identified.
        // eslint-disable-next-line no-async-promise-executor
        const matlabConnection = await new Promise<MatlabConnection | null>(async resolve => {
            if (this.matlabLifecycleManager.isMatlabConnected()) {
                resolve(await this.matlabLifecycleManager.getMatlabConnection())
            } else {
                // MATLAB is not already connected, so wait until it has connected to
                // resolve the connection.
                this.matlabLifecycleManager.eventEmitter.once('connected', async () => {
                    resolve(await this.matlabLifecycleManager.getMatlabConnection())
                })
            }
        })

        if (matlabConnection == null) {
            reportTelemetry(requestType, ActionErrorConditions.MatlabUnavailable)
            return []
        }

        const textDocument = documentManager.get(uri)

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
        const sourceIndex = sourceText.length > 0 ? new SourceIndex(sourceText) : null

        if (hierarchicalDocumentSymbolSupport) {
            return this._createHierarchicalDocumentSymbols(codeInfo, sourceIndex)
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

        return result
    }

    private _createHierarchicalDocumentSymbols (codeInfo: MatlabCodeInfo, sourceIndex: SourceIndex | null = null): DocumentSymbol[] {
        const result: DocumentSymbol[] = []

        const classdef: MatlabClassdefInfo | undefined = codeInfo.globalScopeInfo.classScope?.classdefInfo
        if (classdef != null) {
            const children: DocumentSymbol[] = []
            const classInfo = classdef.classInfo

            classInfo.enumerations.forEach(enumInfo => children.push(
                DocumentSymbol.create(enumInfo.name, undefined, SymbolKind.EnumMember, enumInfo.range, enumInfo.range)
            ))
            classInfo.properties.forEach(propInfo => children.push(
                DocumentSymbol.create(propInfo.name, undefined, SymbolKind.Property, propInfo.range, propInfo.range)
            ))
            if (sourceIndex != null && classdef.eventsBlocks.length > 0) {
                parseEventDeclarations(sourceIndex, classdef).forEach(eventInfo => children.push(
                    DocumentSymbol.create(eventInfo.name, undefined, SymbolKind.Event, eventInfo.range, eventInfo.range)
                ))
            }
            classdef.methodsBlocks.forEach(blockInfo => children.push(
                DocumentSymbol.create(blockInfo.name, undefined, SymbolKind.Method, blockInfo.range, blockInfo.range)
            ))
            classdef.enumerationsBlocks.forEach(blockInfo => children.push(
                DocumentSymbol.create(blockInfo.name, undefined, SymbolKind.EnumMember, blockInfo.range, blockInfo.range)
            ))
            classdef.propertiesBlocks.forEach(blockInfo => children.push(
                DocumentSymbol.create(blockInfo.name, undefined, SymbolKind.Property, blockInfo.range, blockInfo.range)
            ))
            const fileKey = canonicalFileKey(codeInfo.uri)
            classInfo.functionScopes.forEach(functionInfo => {
                const functionScopeInfo = functionInfo.functionScopeInfo
                if (functionScopeInfo != null && functionScopeInfo.parentScope === classdef) {
                    children.push(this._createFunctionDocumentSymbol(functionScopeInfo))
                } else if (
                    functionInfo.prototypeDeclaration != null &&
                    canonicalFileKey(functionInfo.prototypeDeclaration.uri) === fileKey
                ) {
                    const proto = functionInfo.prototypeDeclaration
                    children.push(DocumentSymbol.create(
                        proto.declarationNameId.name,
                        undefined,
                        SymbolKind.Method,
                        proto.range,
                        proto.declarationNameId.range
                    ))
                }
            })

            result.push(DocumentSymbol.create(
                classdef.declarationNameId.name, undefined, SymbolKind.Class,
                classdef.range, classdef.declarationNameId.range, children
            ))
        }

        codeInfo.globalScopeInfo.functionScopes.forEach(functionInfo => {
            if (functionInfo.functionScopeInfo != null) {
                result.push(this._createFunctionDocumentSymbol(functionInfo.functionScopeInfo))
            }
        })

        codeInfo.sections.forEach(sectionInfo => {
            if (sectionInfo.isExplicit) {
                result.push(DocumentSymbol.create(
                    sectionInfo.name, undefined, SymbolKind.Module, sectionInfo.range, sectionInfo.range
                ))
            }
        })

        return result
    }

    private _createFunctionDocumentSymbol (functionScopeInfo: MatlabFunctionScopeInfo): DocumentSymbol {
        const children: DocumentSymbol[] = []
        functionScopeInfo.functionScopes.forEach(functionInfo => {
            if (functionInfo.functionScopeInfo != null) {
                children.push(this._createFunctionDocumentSymbol(functionInfo.functionScopeInfo))
            }
        })

        return DocumentSymbol.create(
            functionScopeInfo.declarationNameId.name, undefined,
            functionScopeInfo.functionInfo.isMethod ? SymbolKind.Method : SymbolKind.Function,
            functionScopeInfo.range, functionScopeInfo.declarationNameId.range, children
        )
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
