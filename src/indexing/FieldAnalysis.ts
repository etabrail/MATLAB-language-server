// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import type { SymbolSourceRecord } from './CommittedSource'
import type { FieldPathOccurrence, FieldOccurrence } from './FieldOccurrences'
import type { FieldCoverageResult, ShapeDimension } from './FieldCoverage'
import type { FieldPathUnresolvedCandidate, UsageDimension } from './FieldCandidates'

export interface UnsupportedFieldAnalysis {
    readonly outcome: 'unsupported'
    readonly reason: string
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface SelectedField {
    readonly uri: string
    readonly range: Range
    readonly rootVariable: string
    readonly segments: readonly string[]
    readonly enclosingScope: string
    readonly origins: readonly string[]
}

export interface FieldAnalysis<D> extends FieldCoverageResult<D> {
    readonly outcome: 'analyzed'
    readonly query: SelectedField
    readonly sourcesByUri: ReadonlyMap<string, SymbolSourceRecord>
    readonly unresolvedCandidates: readonly FieldPathUnresolvedCandidate[]
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

export interface FieldPathUsageAnalysis extends FieldAnalysis<UsageDimension> {
    readonly producers: readonly FieldPathOccurrence[]
    readonly readers: readonly FieldPathOccurrence[]
    readonly existenceChecks: readonly FieldPathOccurrence[]
}

export type StructFieldPresence = 'always' | 'conditional' | 'never'
export type StructFieldConsumption = 'required' | 'optional' | 'never'

export interface ShapeCounts {
    uri: string
    producers: number
    readers: number
    existenceChecks: number
}

export type FieldSourceCounts = Readonly<ShapeCounts>

export type StructShapeSiteMode = 'sampled' | 'counts'

export interface StructShapeSites<TSite> {
    readonly producers: readonly TSite[]
    readonly readers: readonly TSite[]
    readonly existenceChecks: readonly TSite[]
}

export type StructShapeFieldNode<TSites, TCounts> = TSites & {
    readonly produced: StructFieldPresence
    readonly consumed: StructFieldConsumption
    readonly hasExistenceCheck: boolean
    readonly status: 'complete' | 'partial'
    readonly truncatedByDepth?: boolean
    readonly omittedBySource?: readonly TCounts[]
    readonly children: Readonly<Record<string, StructShapeFieldNode<TSites, TCounts>>>
}

export type AnalyzedShapeNode = StructShapeFieldNode<StructShapeSites<FieldOccurrence>, FieldSourceCounts>

export interface StructShapeAnalysis extends FieldAnalysis<ShapeDimension> {
    readonly maxDepth: number
    readonly siteMode: StructShapeSiteMode
    readonly truncatedByDepth: boolean
    readonly fields: Readonly<Record<string, AnalyzedShapeNode>>
}

export function makeUnsupportedResult (
    reason: string,
    failedFiles: readonly string[] = [],
    skippedFiles: readonly string[] = []
): UnsupportedFieldAnalysis {
    return { outcome: 'unsupported', reason, failedFiles, skippedFiles }
}
