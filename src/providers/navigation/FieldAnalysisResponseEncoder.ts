// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import type { SymbolSourceRecord } from '../../indexing/CommittedSource'
import type { FieldPathUnresolvedCandidate, UsageDimension } from '../../indexing/FieldCandidates'
import type { FieldCoverageResult, ShapeDimension } from '../../indexing/FieldCoverage'
import type {
    FieldAnalysis,
    FieldPathUsageAnalysis,
    FieldSourceCounts,
    SelectedField,
    StructShapeAnalysis,
    StructShapeFieldNode,
    StructShapeSites,
    UnsupportedFieldAnalysis
} from '../../indexing/FieldPathEngine'
import type { FieldMatchRole, FieldOccurrence, FieldPathOccurrence } from '../../indexing/FieldOccurrences'
import { canonicalFileKey } from '../../utils/CanonicalUriUtils'

type SourceReference<T> = Omit<T, 'uri'> & { readonly sourceId: number }
type FieldSelection = SourceReference<SelectedField>
type FieldSiteContext = SourceReference<Omit<FieldOccurrence, 'range'>>

interface FieldSite {
    readonly contextId: number
    readonly range: Range
}

interface FieldUsageSite extends FieldSite {
    readonly matchRole: FieldMatchRole
    readonly originLabel?: string
}

interface FieldResponse<D> extends FieldCoverageResult<D> {
    readonly outcome: 'analyzed'
    readonly workspaceScope: 'closed_world_indexed_workspace'
    readonly query: FieldSelection
    readonly sources: readonly SymbolSourceRecord[]
    readonly unresolvedCandidates: ReadonlyArray<SourceReference<FieldPathUnresolvedCandidate>>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

interface EncodedUsages extends FieldResponse<UsageDimension> {
    readonly siteContexts: readonly FieldSiteContext[]
    readonly producers: readonly FieldUsageSite[]
    readonly readers: readonly FieldUsageSite[]
    readonly existenceChecks: readonly FieldUsageSite[]
}

type EncodedFields<TSites> = Readonly<Record<string, StructShapeFieldNode<TSites, SourceReference<FieldSourceCounts>>>>
type NoSamples = { readonly [K in keyof StructShapeSites<never>]?: never }

interface ShapeResponse extends FieldResponse<ShapeDimension> {
    readonly maxDepth: number
    readonly truncatedByDepth: boolean
}

type EncodedShape = ShapeResponse & (
    | { readonly fields: EncodedFields<NoSamples> }
    | { readonly fields: EncodedFields<StructShapeSites<FieldSite>>, readonly siteContexts: readonly FieldSiteContext[] }
)

export type FieldPathUsagesWithStatusResult = EncodedUsages | UnsupportedFieldAnalysis
export type StructShapeWithStatusResult = EncodedShape | UnsupportedFieldAnalysis

/** Intern the sources and site contexts of one successful attempt. */
export class FieldAnalysisResponseEncoder<D> {
    private readonly sources: SymbolSourceRecord[] = []
    private readonly sourceIds = new Map<string, number>()
    private readonly siteContexts: FieldSiteContext[] = []
    private readonly byExpression = new Map<string, Map<string, number>>()
    private readonly query: FieldSelection

    private constructor (private readonly analysis: FieldAnalysis<D>) {
        this.query = this.locate(analysis.query)
    }

    static usages (analysis: FieldPathUsageAnalysis): EncodedUsages {
        const encoder = new FieldAnalysisResponseEncoder(analysis)
        return encoder.finish({
            siteContexts: encoder.siteContexts,
            producers: analysis.producers.map(item => encoder.usage(item)),
            readers: analysis.readers.map(item => encoder.usage(item)),
            existenceChecks: analysis.existenceChecks.map(item => encoder.usage(item))
        })
    }

    static shape (analysis: StructShapeAnalysis): EncodedShape {
        const encoder = new FieldAnalysisResponseEncoder(analysis)
        const { maxDepth, truncatedByDepth, fields } = analysis
        if (analysis.siteMode === 'counts') {
            return encoder.finish({
                maxDepth,
                truncatedByDepth,
                fields: encoder.fields<NoSamples>(fields, () => ({}))
            })
        }
        return encoder.finish({
            maxDepth,
            truncatedByDepth,
            siteContexts: encoder.siteContexts,
            fields: encoder.fields(fields, sites => ({
                producers: sites.producers.map(item => encoder.site(item)),
                readers: sites.readers.map(item => encoder.site(item)),
                existenceChecks: sites.existenceChecks.map(item => encoder.site(item))
            }))
        })
    }

    private sourceId (uri: string): number {
        const key = canonicalFileKey(uri)
        const id = this.sourceIds.get(key)
        if (id != null) return id
        const source = this.analysis.sourcesByKey.get(key)
        if (source == null) throw new Error(`Field location has no committed source: ${key}`)
        const next = this.sources.length
        this.sourceIds.set(key, next)
        this.sources.push(source)
        return next
    }

    private locate<T extends { readonly uri: string }> ({ uri, ...item }: T): SourceReference<T> {
        return { sourceId: this.sourceId(uri), ...item }
    }

    private site (item: FieldOccurrence): FieldSite {
        const { uri, range, expression, enclosingScope, syntaxKind, conditional, viaHelper } = item
        const sourceId = this.sourceId(uri)
        // A large struct constructor can occur in hundreds of sites. Avoid serializing it for each key.
        let ids = this.byExpression.get(expression)
        if (ids == null) {
            ids = new Map()
            this.byExpression.set(expression, ids)
        }
        const key = JSON.stringify([sourceId, enclosingScope, syntaxKind, conditional, viaHelper])
        let contextId = ids.get(key)
        if (contextId == null) {
            contextId = this.siteContexts.length
            ids.set(key, contextId)
            this.siteContexts.push({
                sourceId,
                expression,
                enclosingScope,
                syntaxKind,
                conditional,
                ...(viaHelper != null ? { viaHelper } : {})
            })
        }
        return { contextId, range }
    }

    private usage (item: FieldPathOccurrence): FieldUsageSite {
        const { matchRole, originLabel } = item
        return { ...this.site(item), matchRole, ...(originLabel != null ? { originLabel } : {}) }
    }

    private fields<TSites> (
        fields: StructShapeAnalysis['fields'],
        encodeSites: (sites: StructShapeSites<FieldOccurrence>) => TSites
    ): EncodedFields<TSites> {
        return Object.fromEntries(Object.entries(fields).map(([key, field]) => {
            const { omittedBySource, producers, readers, existenceChecks, children, ...metadata } = field
            return [key, {
                ...metadata,
                ...encodeSites({ producers, readers, existenceChecks }),
                ...(omittedBySource != null ? { omittedBySource: omittedBySource.map(row => this.locate(row)) } : {}),
                children: this.fields(children, encodeSites)
            }]
        }))
    }

    private finish<T> (payload: T): FieldResponse<D> & T {
        const { coverageCauses, unresolvedCandidateCount, unresolvedCandidates, failedFiles, skippedFiles } = this.analysis
        const response: FieldResponse<D> = {
            outcome: 'analyzed',
            workspaceScope: 'closed_world_indexed_workspace',
            query: this.query,
            sources: this.sources,
            coverageCauses,
            unresolvedCandidateCount,
            unresolvedCandidates: unresolvedCandidates.map(item => this.locate(item)),
            failedFiles,
            skippedFiles
        }
        return { ...response, ...payload }
    }
}
