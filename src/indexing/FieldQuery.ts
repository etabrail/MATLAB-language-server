// Copyright 2026 The MathWorks, Inc.

import type { Position } from 'vscode-languageserver'
import Logger from '../logging/Logger'
import type { FieldCandidates } from './FieldCandidates'
import type { FileFieldPathIR } from './FieldPathExtractor'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    UnsupportedFieldAnalysis,
    FieldAnalysis,
    makeUnsupportedResult
} from './FieldAnalysis'
import type { RecordedCursorSite, RecordedStructCursorSite, RecordedFieldCursor } from './FieldVersionGraph'
import type { FieldCoverageResult } from './FieldCoverage'
import { ClassNameResolutionDeps, resolveStaticReceiverClass } from './StaticReceiverTypeResolver'
import type { ScopedVisitContext } from './MatlabSourceRecovery'
import type { FieldFileCoverage, FieldGraphData, FieldPathEngineDependencies } from './FieldWorkspace'

interface WorkspaceFieldGraphBuildResult<C extends RecordedFieldCursor> extends FieldGraphData {
    readonly targetIR: FileFieldPathIR
    readonly matchingCursors: C[]
}

export type FieldGraphOutcome<C extends RecordedFieldCursor> = FieldFileCoverage & (
    | { readonly ok: true, readonly data: WorkspaceFieldGraphBuildResult<C> }
    | { readonly ok: false, readonly reason: string }
)

/** Preserve the committed revisions of this attempt until its selected sites can be encoded. */
export function fieldAnalysis<D> (
    workspace: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    selected: RecordedCursorSite | RecordedStructCursorSite,
    origins: ReadonlySet<string>,
    candidates: FieldCandidates,
    coverage: FieldCoverageResult<D>
): FieldAnalysis<D> {
    const { data, failedFiles, skippedFiles } = workspace
    if (candidates.size > 0) {
        Logger.log(`Field candidate counts ${JSON.stringify(candidates.breakdown())}`)
    }
    return {
        outcome: 'analyzed',
        ...coverage,
        query: {
            uri: data.targetIR.uri,
            range: selected.range,
            rootVariable: selected.rootVarName,
            segments: 'path' in selected ? [...(selected.basePath ?? []), ...selected.path] : selected.prefixPath,
            enclosingScope: selected.enclosingScope,
            origins: Array.from(origins).sort()
        },
        sourcesByUri: data.sourcesByUri,
        unresolvedCandidates: candidates.examples(),
        failedFiles,
        skippedFiles
    }
}

async function checkNonStructClassReceiver (
    rootVarName: string,
    scopeKey: string,
    targetIR: FileFieldPathIR,
    deps: FieldPathEngineDependencies
): Promise<string | null> {
    if (rootVarName === '<struct>' || rootVarName === '<expr>') {
        return null
    }
    const ownedScopeContexts: ScopedVisitContext[] = targetIR.scopes.map(s => ({
        scope: s.scope,
        scopeKey: s.scopeKey,
        importTable: s.importTable,
        parentFunctionScopes: s.parentFunctionScopes,
        parentImportTables: s.parentFunctionScopes.map(
            pFn => targetIR.scopes.find(ts => ts.scope === pFn)?.importTable ?? s.importTable
        )
    }))
    const curCtx = ownedScopeContexts.find(c => c.scopeKey === scopeKey)
    if (curCtx == null) {
        return null
    }
    const classDeps: ClassNameResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        pathResolver: deps.pathResolver,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch: deps.pathEpoch,
        isUriInWorkspace: deps.isUriInWorkspace,
        requireSingleParamForSelfReceiver: true
    }
    const receiverClass = await resolveStaticReceiverClass(
        rootVarName,
        curCtx,
        targetIR.codeInfo,
        targetIR.uri,
        targetIR.sourceIndex,
        ownedScopeContexts,
        classDeps
    )
    if (
        (receiverClass.kind === 'workspace_class' || receiverClass.kind === 'external_class' || receiverClass.kind === 'primitive_type') &&
        receiverClass.qualifiedName.toLowerCase() !== 'struct'
    ) {
        return receiverClass.qualifiedName
    }
    return null
}

export function sameCursorRange (a: RecordedFieldCursor, b: RecordedFieldCursor): boolean {
    return a.scopeKey === b.scopeKey &&
        a.range.start.line === b.range.start.line &&
        a.range.start.character === b.range.start.character &&
        a.range.end.line === b.range.end.line &&
        a.range.end.character === b.range.end.character
}

export function findSyntaxIssueResult (
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    position: Position
): UnsupportedFieldAnalysis | null {
    for (const issue of built.data.targetIR.syntaxIssues) {
        if (isPositionWithinRange(position, issue.range)) {
            return makeUnsupportedResult(
                `Target expression failed syntax recovery (${issue.reason}).`,
                built.failedFiles,
                built.skippedFiles
            )
        }
    }
    return null
}

export async function validateSelectedFieldCursor (
    selected: RecordedFieldCursor,
    built: Extract<FieldGraphOutcome<RecordedFieldCursor>, { ok: true }>,
    deps: FieldPathEngineDependencies,
    messages: {
        readonly defaultUnsupportedReason: string
        readonly nonStructMessage: (className: string) => string
    }
): Promise<UnsupportedFieldAnalysis | null> {
    if (selected.cursorKind === 'unsupported') {
        return makeUnsupportedResult(
            selected.unsupportedReason ?? messages.defaultUnsupportedReason,
            built.failedFiles,
            built.skippedFiles
        )
    }
    // Struct-literal keys (including call-site `Name=Value` argument keys) are struct field names,
    // not receiver variable lookups in the caller scope.
    if (selected.cursorKind === 'struct_key') {
        return null
    }
    const nonStructClass = await checkNonStructClassReceiver(
        selected.rootVarName,
        selected.scopeKey,
        built.data.targetIR,
        deps
    )
    if (nonStructClass != null) {
        return makeUnsupportedResult(
            messages.nonStructMessage(nonStructClass),
            built.failedFiles,
            built.skippedFiles
        )
    }
    return null
}
