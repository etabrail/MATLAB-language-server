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
    getScopeUri,
    isTransposeQuote,
    parsePersistentDeclarations,
    readDottedIdentifierAt,
    ScopedVisitContext,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { trySkipMatlabBlockComment } from '../../indexing/DynamicDispatchAnalyzer'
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
import { canonicalFileKey, toCanonicalFileUri } from '../../utils/CanonicalUriUtils'
import {
    hasUtf8Bom,
    isPositionWithinRange,
    lspPositionToAnalysisPosition,
    shiftTypeHierarchyItemsForOpenBom
} from '../../utils/PositionUtils'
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

function isOffsetInCommentOrString (text: string, targetOffset: number): boolean {
    let i = 0
    let inSingle = false
    let inDouble = false
    while (i < text.length && i < targetOffset) {
        const ch = text[i]
        if (inDouble) {
            if (ch === '\n') {
                inDouble = false
            } else if (ch === '"') {
                if (i + 1 < text.length && text[i + 1] === '"') {
                    i += 2
                    continue
                }
                inDouble = false
            }
            i += 1
            continue
        }
        if (inSingle) {
            if (ch === '\n') {
                inSingle = false
            } else if (ch === '\'') {
                if (i + 1 < text.length && text[i + 1] === '\'') {
                    i += 2
                    continue
                }
                inSingle = false
            }
            i += 1
            continue
        }
        if (ch === '"') {
            inDouble = true
            i += 1
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            inSingle = true
            i += 1
            continue
        }
        if (ch === '%') {
            const afterBlock = trySkipMatlabBlockComment(text, i)
            if (afterBlock >= 0) {
                if (targetOffset < afterBlock) {
                    return true
                }
                i = afterBlock
                continue
            }
            const nl = text.indexOf('\n', i)
            const lineEnd = nl < 0 ? text.length : nl
            if (targetOffset < lineEnd) {
                return true
            }
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i + 3)
            const lineEnd = nl < 0 ? text.length : nl
            if (targetOffset < lineEnd) {
                return true
            }
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        i += 1
    }
    return inSingle || inDouble
}

function extractDottedNameCoveringPosition (sourceIndex: SourceIndex, position: Position): { readonly name: string, readonly startOffset: number } | null {
    const text = sourceIndex.text
    let offset = sourceIndex.positionToOffset(position)
    if (offset >= text.length || !isIdentPart(text[offset])) {
        if (offset > 0 && isIdentPart(text[offset - 1])) {
            offset -= 1
        } else {
            return null
        }
    }
    if (isOffsetInCommentOrString(text, offset)) {
        return null
    }
    // Find end of the identifier segment covering `position` so `Class.staticMethod()` with cursor on
    // `Class` extracts `Class` rather than `Class.staticMethod`.
    let segEnd = offset
    while (segEnd < text.length && isIdentPart(text[segEnd])) {
        segEnd += 1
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
    // Reject member accesses on non-identifier expressions such as `getObj().ClassName` or `arr(1).ClassName`
    let beforeStart = start - 1
    while (beforeStart >= 0 && (text[beforeStart] === ' ' || text[beforeStart] === '\t')) {
        beforeStart -= 1
    }
    if (beforeStart >= 0 && text[beforeStart] === '.') {
        return null
    }
    const dotted = readDottedIdentifierAt(sourceIndex, start, { mode: 'prefix' })
    if (dotted == null) {
        return null
    }
    const prefixComponents = dotted.components.filter(c => sourceIndex.positionToOffset(c.range.end) <= segEnd)
    if (prefixComponents.length === 0) {
        return null
    }
    return {
        name: prefixComponents.map(c => c.name).join('.'),
        startOffset: start
    }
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

function resolveEnclosingScopeContext (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    position: Position,
    inheritNestedImports: boolean
): ScopedVisitContext | undefined {
    const scopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
    // Pick the innermost scope containing `position` (scopes[0] is global)
    let best = scopes[0]
    for (let i = 1; i < scopes.length; i++) {
        const sc = scopes[i]
        if ('range' in sc.scope && isPositionWithinRange(position, sc.scope.range)) {
            best = sc
        }
    }
    return best
}

function resolveEnclosingScopeImports (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    position: Position,
    inheritNestedImports: boolean
): ActiveImportsSnapshot | undefined {
    return resolveEnclosingScopeContext(codeInfo, sourceIndex, position, inheritNestedImports)?.importTable.getScopeImports()
}

function isArgumentsBlockTypePosition (
    sourceIndex: SourceIndex,
    blockRange: { readonly start: Position, readonly end: Position },
    startOffset: number
): boolean {
    const text = sourceIndex.text
    const blockStart = sourceIndex.positionToOffset(blockRange.start)
    // Walk back to the start of the logical statement inside this arguments block
    let stmtStart = startOffset
    let parenDepth = 0
    while (stmtStart > blockStart) {
        const ch = text[stmtStart - 1]
        if (ch === ')' || ch === ']' || ch === '}') {
            parenDepth += 1
        } else if (ch === '(' || ch === '[' || ch === '{') {
            parenDepth = Math.max(0, parenDepth - 1)
        } else if (parenDepth === 0 && (ch === '\n' || ch === ';' || ch === ',')) {
            break
        }
        stmtStart -= 1
    }
    const prefix = text.slice(stmtStart, startOffset)
    // Must follow a declared parameter name (not BE the leading parameter name / `opts.Field`),
    // and must not appear after a top-level `=` default-value initializer.
    let d = 0
    for (let i = 0; i < prefix.length; i++) {
        const c = prefix[i]
        if (c === '(' || c === '[' || c === '{') d += 1
        else if (c === ')' || c === ']' || c === '}') d = Math.max(0, d - 1)
        else if (c === '=' && d === 0) return false
    }
    const trimmedPrefix = prefix.trim()
    if (trimmedPrefix.length === 0 || /^[A-Za-z_]\w*\s*\.$/.test(trimmedPrefix)) {
        return false
    }
    return true
}

function isLeadShadowedByVariableOrLocal (
    leadName: string,
    enclosingCtx: ScopedVisitContext | undefined,
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex,
    position: Position,
    startOffset: number,
    inheritNestedImports: boolean = true
): boolean {
    if (enclosingCtx == null) {
        return false
    }
    // Metaclass (`?pkg.MyClass`) and `arguments` type declarations (after the parameter name, before `=`)
    // are type positions, not value lookups.
    let prev = startOffset - 1
    while (prev >= 0 && (sourceIndex.text[prev] === ' ' || sourceIndex.text[prev] === '\t')) {
        prev -= 1
    }
    if (prev >= 0 && sourceIndex.text[prev] === '?') {
        return false
    }
    const sc = enclosingCtx.scope
    if ('argumentsBlocks' in sc) {
        const argBlock = sc.argumentsBlocks.find(b => isPositionWithinRange(position, b))
        if (argBlock != null && isArgumentsBlockTypePosition(sourceIndex, argBlock, startOffset)) {
            return false
        }
    }
    const scopesToCheck = [sc, ...[...enclosingCtx.parentFunctionScopes].reverse()]
    const importChain = [enclosingCtx.importTable, ...[...enclosingCtx.parentImportTables].reverse()]
    if (!inheritNestedImports) {
        for (const cur of scopesToCheck) {
            if (cur.variables.has(leadName) || cur.globals.has(leadName)) {
                return true
            }
            if ('inputArgs' in cur) {
                if (cur.inputArgs.has(leadName) || cur.outputArgs.has(leadName)) {
                    return true
                }
                if (parsePersistentDeclarations(sourceIndex, cur).has(leadName)) {
                    return true
                }
            }
        }
    }
    for (let i = 0; i < scopesToCheck.length; i++) {
        const cur = scopesToCheck[i]
        if (cur.variables.has(leadName) || cur.globals.has(leadName)) {
            return true
        }
        if ('inputArgs' in cur) {
            if (cur.inputArgs.has(leadName) || cur.outputArgs.has(leadName)) {
                return true
            }
            if (parsePersistentDeclarations(sourceIndex, cur).has(leadName)) {
                return true
            }
        }
        // R2019b+: own exact import outranks nested/file-local functions; pre-R2019b nested functions
        // do not inherit parent-scope imports.
        const curImports = importChain[i]
        if ((inheritNestedImports || i === 0) && (curImports?.getOwnExactByAlias().has(leadName) ?? false)) {
            return false
        }
        const nested = cur.functionScopes.get(leadName)
        if (nested != null && !nested.isConstructor) {
            return true
        }
    }
    const localFn = codeInfo.globalScopeInfo.functionScopes.get(leadName)
    if (localFn != null && !localFn.isPublic && !localFn.isConstructor) {
        return true
    }
    return false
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

        const analysisPosition = lspPositionToAnalysisPosition(params.position, hasUtf8Bom(textDocument))
        if (analysisPosition == null) {
            return null
        }

        const config: Settings = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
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

        return await this.runWithConsistentHierarchy(documentManager, config, async ({ hierarchy, pathEpoch, inheritNestedImports, isUriInWorkspace }) => {
            const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(targetKey)
            if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
                return null
            }

            const codeInfo = entry.codeInfo
            const sourceIndex = SourceIndex.forEntry(entry, documentManager)
            const classdefInfo = codeInfo.globalScopeInfo.classScope?.classdefInfo

            // 1. Cursor directly on the classdef declaration identifier, `classdef` keyword, or constructor declaration
            if (classdefInfo != null) {
                const onDeclName = isPositionWithinRange(analysisPosition, classdefInfo.declarationNameId.range)
                const onClassdefKeyword =
                    analysisPosition.line === classdefInfo.range.start.line &&
                    analysisPosition.character >= classdefInfo.range.start.character &&
                    analysisPosition.character <= classdefInfo.range.start.character + 'classdef'.length
                if (onDeclName || onClassdefKeyword) {
                    const clsNode = hierarchy.getWorkspaceClass(targetKey)
                    return clsNode != null ? shiftTypeHierarchyItemsForOpenBom([makeTypeHierarchyItem(clsNode)], documentManager) : null
                }

                // 2. Cursor on a superclass reference in `classdef Foo < Base1 & pkg.Base2`
                for (const base of classdefInfo.baseClasses) {
                    if (isPositionWithinRange(analysisPosition, base.range)) {
                        const imports = resolveEnclosingScopeImports(codeInfo, sourceIndex, analysisPosition, inheritNestedImports)
                        const resolved = await resolveClassByName(base.name, canonicalUri, imports, {
                            fileInfoIndex: this.deps.fileInfoIndex,
                            pathResolver: this.deps.pathResolver,
                            documentManager,
                            externalMetadataProvider: this.deps.externalMetadataProvider,
                            pathEpoch,
                            isUriInWorkspace,
                            inheritNestedImports
                        })
                        if (resolved.kind === 'workspace_class') {
                            const clsNode = hierarchy.getWorkspaceClass(resolved.canonicalKey)
                            return clsNode != null ? shiftTypeHierarchyItemsForOpenBom([makeTypeHierarchyItem(clsNode)], documentManager) : null
                        }
                        return null
                    }
                }
            }

            // 2b. Cursor directly on a constructor function declaration in THIS file (works for packaged classes and @Class/Class.m)
            const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
            if (assocClassdef != null) {
                const ctorSearchScopes = [
                    ...codeInfo.globalScopeInfo.functionScopes.values(),
                    ...(codeInfo.associatedClassInfo?.functionScopes.values() ?? [])
                ]
                for (const fnInfo of ctorSearchScopes) {
                    const fnScope = fnInfo.functionScopeInfo
                    const declRange = fnScope?.declarationNameId.range
                    if (
                        fnInfo.isConstructor &&
                        fnScope != null &&
                        declRange != null &&
                        canonicalFileKey(getScopeUri(fnScope)) === targetKey &&
                        isPositionWithinRange(analysisPosition, declRange)
                    ) {
                        const assocKey = canonicalFileKey(assocClassdef.parentScope.codeInfo.uri)
                        const clsNode = hierarchy.getWorkspaceClass(assocKey)
                        return clsNode != null ? shiftTypeHierarchyItemsForOpenBom([makeTypeHierarchyItem(clsNode)], documentManager) : null
                    }
                }
            }

            // 3. Cursor on a class reference, constructor call, meta-class (`?pkg.MyClass`), or `arguments` type
            if (sourceIndex == null) {
                return null
            }
            const extracted = extractDottedNameCoveringPosition(sourceIndex, analysisPosition)
            if (extracted == null) {
                return null
            }
            const enclosingCtx = resolveEnclosingScopeContext(codeInfo, sourceIndex, analysisPosition, inheritNestedImports)
            const leadName = extracted.name.split('.')[0]
            if (isLeadShadowedByVariableOrLocal(leadName, enclosingCtx, codeInfo, sourceIndex, analysisPosition, extracted.startOffset, inheritNestedImports)) {
                return null
            }
            // MATLAB metaclass operator `?pkg.Cls` ignores local `import` directives.
            let prevIdx = extracted.startOffset - 1
            while (prevIdx >= 0 && (sourceIndex.text[prevIdx] === ' ' || sourceIndex.text[prevIdx] === '\t')) {
                prevIdx--
            }
            const isMetaClassExpr = prevIdx >= 0 && sourceIndex.text[prevIdx] === '?'
            const imports = isMetaClassExpr ? undefined : enclosingCtx?.importTable.getScopeImports()
            const resolved = await resolveClassByName(extracted.name, canonicalUri, imports, {
                fileInfoIndex: this.deps.fileInfoIndex,
                pathResolver: this.deps.pathResolver,
                documentManager,
                externalMetadataProvider: this.deps.externalMetadataProvider,
                pathEpoch,
                isUriInWorkspace,
                inheritNestedImports
            })
            if (resolved.kind === 'workspace_class') {
                const clsNode = hierarchy.getWorkspaceClass(resolved.canonicalKey)
                return clsNode != null ? shiftTypeHierarchyItemsForOpenBom([makeTypeHierarchyItem(clsNode)], documentManager) : null
            }
            return null
        }, targetKey)
    }

    async handleSupertypes (
        params: TypeHierarchySupertypesParams,
        documentManager: TextDocuments<TextDocument>
    ): Promise<TypeHierarchyItem[] | null> {
        const classKey = extractClassKeyFromItem(params.item)
        if (classKey == null) {
            return []
        }

        const config: Settings = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return null
        }

        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        return await this.runWithConsistentHierarchy(documentManager, config, ({ hierarchy }) => {
            return shiftTypeHierarchyItemsForOpenBom(
                hierarchy.getLegalDirectSuperclasses(classKey).map(makeTypeHierarchyItem),
                documentManager
            )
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

        const config: Settings = await ConfigurationManager.getConfiguration()
        if (!config.indexWorkspace) {
            return null
        }

        const matlabConnection = await this.deps.matlabLifecycleManager.getMatlabConnection(true)
        if (matlabConnection == null) {
            LifecycleNotificationHelper.notifyMatlabRequirement()
            throw new ResponseError(LSPErrorCodes.RequestFailed, 'MATLAB is unavailable.')
        }

        return await this.runWithConsistentHierarchy(documentManager, config, ({ hierarchy }) => {
            return shiftTypeHierarchyItemsForOpenBom(
                hierarchy.getLegalDirectSubclasses(classKey).map(makeTypeHierarchyItem),
                documentManager
            )
        })
    }

    private async runWithConsistentHierarchy<T> (
        documentManager: TextDocuments<TextDocument>,
        config: Settings,
        execute: (ctx: {
            readonly hierarchy: ClassHierarchyIndex
            readonly pathEpoch: number
            readonly inheritNestedImports: boolean
            readonly isUriInWorkspace: (uri: string) => boolean
        }) => Promise<T> | T,
        extraOpenDocKey?: string
    ): Promise<T | null> {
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

            // Verify every open eligible document (and any open non-workspace target document) matches its live TextDocument version
            let openDocVersionMismatch = false
            for (const doc of documentManager.all()) {
                const docKey = canonicalFileKey(toCanonicalFileUri(doc.uri))
                if (!eligible.keysToIndex.has(docKey) && docKey !== extraOpenDocKey) {
                    continue
                }
                const entry = this.deps.fileInfoIndex.getEntryByCanonicalKey(docKey)
                if (entry?.lifecycleState !== 'open' || entry.indexedOpenVersion !== doc.version) {
                    openDocVersionMismatch = true
                    break
                }
            }
            if (openDocVersionMismatch) {
                continue
            }

            const isUriInWorkspace = (targetUri: string): boolean => {
                return eligible.keysToIndex.has(canonicalFileKey(toCanonicalFileUri(targetUri)))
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
