// Copyright 2026 The MathWorks, Inc.

import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import type { UnsupportedFieldAnalysis, FieldPathUsageAnalysis, StructShapeAnalysis } from './FieldAnalysis'
import type { RecordedCursorSite, RecordedStructCursorSite, RecordedFieldCursor } from './FieldVersionGraph'
import type {
    WorkspaceFieldSolveOptions,
    CachedWorkspaceFieldSolve,
    FindFieldPathUsagesOptions,
    DescribeStructShapeOptions
} from './FieldWorkspace'
import type { FieldGraphOutcome } from './FieldQuery'
import { findFieldPathUsagesFromGraph } from './FieldPathUsageQuery'
import { describeStructShapeFromGraph } from './StructShapeQuery'
import { indexFieldCursors, matchingFieldCursors } from './FieldCursors'
import { solveWorkspaceFields } from './WorkspaceFieldSolver'

export {
    FieldAnalysis,
    FieldPathUsageAnalysis,
    FieldSourceCounts,
    SelectedField,
    StructFieldConsumption,
    StructFieldPresence,
    StructShapeAnalysis,
    StructShapeFieldNode,
    StructShapeSiteMode,
    StructShapeSites,
    UnsupportedFieldAnalysis,
    makeUnsupportedResult
} from './FieldAnalysis'
export {
    FieldPathEngineDependencies,
    CachedWorkspaceFieldSolve,
    DescribeStructShapeOptions,
    FindFieldPathUsagesOptions,
    WorkspaceFieldSolveOptions
} from './FieldWorkspace'

/**
 * Builds a cursor-independent, frozen workspace field-graph solve that can be reused across
 * repeated `findFieldPathUsages` and `describeStructShape` queries on the same immutable
 * `WorkspaceAnalysisSnapshot`.
 */
export async function buildWorkspaceFieldSolveCache (
    options: WorkspaceFieldSolveOptions
): Promise<CachedWorkspaceFieldSolve> {
    const { matchingCursors, ...solve } = await solveWorkspaceFields(options, { kind: 'all' })
    solve.graph.freeze()
    return { ...solve, cursorsByFileKey: indexFieldCursors(matchingCursors) }
}

async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    kind: 'usage'
): Promise<FieldGraphOutcome<RecordedCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    kind: 'shape'
): Promise<FieldGraphOutcome<RecordedStructCursorSite>>
async function buildWorkspaceFieldGraph (
    options: FindFieldPathUsagesOptions,
    kind: 'usage' | 'shape'
): Promise<FieldGraphOutcome<RecordedFieldCursor>> {
    const canonicalTargetUri = toCanonicalFileUri(options.targetUri)
    const targetKey = canonicalFileKey(canonicalTargetUri)

    if (!options.eligibleKeys.has(targetKey)) {
        return {
            ok: false,
            failedFiles: options.failedFiles,
            skippedFiles: options.skippedFiles,
            reason: `Target file is excluded from indexed workspace analysis: ${canonicalTargetUri}`
        }
    }

    // A truncated cursor index needs a targeted pass. A graph budget failure applies to every cursor.
    const cursorRequest = { kind, targetKey, position: options.position }
    const cached = options.cachedSolve
    const solve = cached != null && (!cached.cursorMapTruncated || cached.budgetExceededReason != null)
        ? cached
        : await solveWorkspaceFields(options, cursorRequest)
    const { failedFiles, skippedFiles, budgetExceededReason } = solve
    if (budgetExceededReason != null) {
        return { ok: false, failedFiles, skippedFiles, reason: budgetExceededReason }
    }
    const targetIR = solve.fileIRs.get(targetKey)
    if (targetIR == null) {
        return {
            ok: false,
            failedFiles,
            skippedFiles,
            reason: `Target file lacks a verified indexed source: ${canonicalTargetUri}`
        }
    }
    const fromCache = 'cursorsByFileKey' in solve
    return {
        ok: true,
        failedFiles,
        skippedFiles,
        data: {
            sourcesByUri: solve.sourcesByUri,
            targetIR,
            graph: solve.graph,
            recordedAccesses: solve.recordedAccesses,
            matchingCursors: fromCache
                ? matchingFieldCursors(solve.cursorsByFileKey, cursorRequest)
                : solve.matchingCursors,
            unlinkedAccesses: solve.unlinkedAccesses,
            workspaceCandidates: fromCache ? solve.workspaceCandidates.clone() : solve.workspaceCandidates,
            unspecializedLocalHelperScopes: solve.unspecializedLocalHelperScopes
        }
    }
}

export async function findFieldPathUsages (
    options: FindFieldPathUsagesOptions
): Promise<FieldPathUsageAnalysis | UnsupportedFieldAnalysis> {
    const built = await buildWorkspaceFieldGraph(options, 'usage')
    return await findFieldPathUsagesFromGraph(built, options)
}

export async function describeStructShape (
    options: DescribeStructShapeOptions
): Promise<StructShapeAnalysis | UnsupportedFieldAnalysis> {
    const built = await buildWorkspaceFieldGraph(options, 'shape')
    return await describeStructShapeFromGraph(built, options)
}
