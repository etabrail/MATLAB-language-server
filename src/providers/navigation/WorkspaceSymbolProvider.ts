// Copyright 2026 The MathWorks, Inc.

import {
    ErrorCodes,
    ResponseError,
    SymbolInformation,
    SymbolKind,
    TextDocuments,
    WorkspaceSymbolParams
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import MatlabSymbolCatalog, {
    SymbolMatchMode,
    SymbolQueryParams,
    SymbolQueryResult,
    SymbolQueryScope,
    SymbolQueryView,
    SymbolSelector
} from '../../indexing/MatlabSymbolCatalog'
import { SymbolPathSegment } from '../../indexing/MatlabSymbolTree'
import { collectEligibleWorkspaceKeys } from '../../indexing/WorkspaceAnalysisSnapshot'
import ConfigurationManager from '../../lifecycle/ConfigurationManager'
import {
    isFileUri,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import SymbolQueryAnalysisSession, { SymbolQueryAnalysisServices } from './SymbolQueryAnalysisSession'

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

class WorkspaceSymbolProvider {
    constructor (private readonly services: SymbolQueryAnalysisServices) {}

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
        if (!this.services.matlabLifecycleManager.isMatlabConnected()) {
            return []
        }

        const config = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return []
        }

        const wsState = this.services.workspaceIndexer.getState()
        if (wsState.state === 'idle' || wsState.state === 'failed') {
            return []
        }

        const eligible = collectEligibleWorkspaceKeys(wsState, config, {
            documentManager,
            fileInfoIndex: this.services.fileInfoIndex,
            workspaceIndexer: this.services.workspaceIndexer
        })

        const catalog = MatlabSymbolCatalog.build({
            eligibleKeys: eligible.keysToIndex,
            failedFiles: eligible.failedFiles,
            skippedFiles: eligible.skippedFiles,
            fileInfoIndex: this.services.fileInfoIndex
        })

        return catalog.queryForStandardWorkspaceSymbol(params.query ?? '')
    }

    /**
     * Handles custom `matlab/querySymbols` requests (protocol v4), serving authoritative
     * MATLAB qualification, view-projected `@Class` membership, exact selector matching,
     * complete v4 source revision records, and tri-state completeness verified against an
     * immutable analysis snapshot.
     */
    async handleQuerySymbolsRequest (
        rawParams: SymbolQueryParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<SymbolQueryResult> {
        const params = validateSymbolQueryParams(rawParams)
        const session = new SymbolQueryAnalysisSession(this.services, params, documentManager)
        return await session.run()
    }
}

export default WorkspaceSymbolProvider
