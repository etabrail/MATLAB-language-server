// Copyright 2026 The MathWorks, Inc.

export type FieldPathCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type UsageDimension = 'producer' | 'reader' | 'existence_check'
export type ShapeDimension = 'produced' | 'consumed'

type CauseKind =
    | 'unresolved_candidates'
    | 'workspace_discovery'
    | 'failed_files'
    | 'skipped_files'
    | 'release_unavailable'
    | 'field_limit'
    | 'analysis_limit'
    | 'analysis_incomplete'

interface CoverageCause<D> {
    readonly kind: CauseKind
    readonly affects: readonly D[]
}

export interface FieldCoverageResult<D> {
    readonly status: FieldPathCompletenessStatus
    readonly unsupportedReason?: string
    readonly unresolvedCandidateCount: number
    readonly coverageCauses: ReadonlyArray<CoverageCause<D>>
}

export interface WorkspaceCoverage {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly workspaceDiscoveryIncomplete: boolean
    readonly missingReleaseEnv: boolean
}

interface Candidate {
    readonly category: UsageDimension | 'all'
}

interface ShapeLimits {
    readonly producedLimit: boolean
    readonly consumedLimit: boolean
    readonly fieldLimit: boolean
    readonly unspecializedHelper: boolean
}

/** Compute coverage from the full analysis, independently of the examples selected for display. */
export class FieldCoverage<D extends UsageDimension | ShapeDimension> {
    private readonly effects = new Map<CauseKind, Set<D>>()

    private constructor (
        private readonly dimensions: readonly D[],
        private readonly candidateCount: number,
        workspace: WorkspaceCoverage
    ) {
        if (workspace.failedFiles.length > 0) this.record('failed_files')
        if (workspace.skippedFiles.length > 0) this.record('skipped_files')
        if (workspace.workspaceDiscoveryIncomplete) this.record('workspace_discovery')
        if (workspace.missingReleaseEnv) this.record('release_unavailable')
    }

    static usages (
        workspace: WorkspaceCoverage,
        candidates: readonly Candidate[],
        uncertainPresence: boolean
    ): FieldCoverage<UsageDimension> {
        const coverage = new FieldCoverage<UsageDimension>(['producer', 'reader', 'existence_check'], candidates.length, workspace)
        for (const { category } of candidates) {
            coverage.record('unresolved_candidates', category)
        }
        if (uncertainPresence) coverage.record('unresolved_candidates')
        return coverage
    }

    static shape (
        workspace: WorkspaceCoverage,
        candidates: readonly Candidate[],
        limits: ShapeLimits
    ): FieldCoverage<ShapeDimension> {
        const coverage = new FieldCoverage<ShapeDimension>(['produced', 'consumed'], candidates.length, workspace)
        for (const { category } of candidates) {
            coverage.record('unresolved_candidates', category === 'producer' ? 'produced' : category === 'all' ? 'all' : 'consumed')
        }
        if (limits.producedLimit) coverage.record('analysis_limit', 'produced')
        if (limits.consumedLimit) coverage.record('analysis_limit', 'consumed')
        if (limits.unspecializedHelper) coverage.record('analysis_incomplete', 'consumed')
        if (limits.fieldLimit) coverage.record('field_limit')
        return coverage
    }

    private record (kind: CauseKind, dimension: D | 'all' = 'all'): void {
        let affected = this.effects.get(kind)
        if (affected == null) {
            affected = new Set<D>()
            this.effects.set(kind, affected)
        }
        if (dimension === 'all') {
            for (const item of this.dimensions) affected.add(item)
        } else {
            affected.add(dimension)
        }
    }

    statusFor (dimension: D): 'complete' | 'partial' {
        for (const affected of this.effects.values()) {
            if (affected.has(dimension)) return 'partial'
        }
        return 'complete'
    }

    result (): FieldCoverageResult<D> {
        return {
            status: this.effects.size === 0 ? 'complete' : 'partial',
            unresolvedCandidateCount: this.candidateCount,
            coverageCauses: Array.from(this.effects, ([kind, affected]) => ({
                kind,
                affects: this.dimensions.filter(item => affected.has(item))
            }))
        }
    }
}
