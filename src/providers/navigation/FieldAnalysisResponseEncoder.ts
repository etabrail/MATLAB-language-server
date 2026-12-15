// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import type { SymbolSourceRecord } from '../../indexing/CommittedSource'
import type { FieldPathUnresolvedCandidate, UsageDimension } from '../../indexing/FieldCandidates'
import type { FieldCoverageResult, ShapeDimension } from '../../indexing/FieldCoverage'
import type {
    FieldAnalysis,
    FieldMatchRole,
    FieldOccurrence,
    FieldPathOccurrence,
    FieldPathUsageAnalysis,
    FieldSourceCounts,
    SelectedField,
    StructShapeAnalysis,
    StructShapeFieldNode,
    UnsupportedFieldAnalysis
} from '../../indexing/FieldPathEngine'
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
    readonly siteContexts: readonly FieldSiteContext[]
    readonly unresolvedCandidates: ReadonlyArray<SourceReference<FieldPathUnresolvedCandidate>>
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
}

interface EncodedUsages extends FieldResponse<UsageDimension> {
    readonly producers: readonly FieldUsageSite[]
    readonly readers: readonly FieldUsageSite[]
    readonly existenceChecks: readonly FieldUsageSite[]
}

interface EncodedShape extends FieldResponse<ShapeDimension> {
    readonly maxDepth: number
    readonly truncatedByDepth: boolean
    readonly fields: Readonly<Record<string, StructShapeFieldNode<FieldSite, SourceReference<FieldSourceCounts>>>>
}

export type FieldPathUsagesWithStatusResult = EncodedUsages | UnsupportedFieldAnalysis
export type StructShapeWithStatusResult = EncodedShape | UnsupportedFieldAnalysis

/** Assign source and context IDs in first-use order for one successful attempt. */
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
            producers: analysis.producers.map(item => encoder.usage(item)),
            readers: analysis.readers.map(item => encoder.usage(item)),
            existenceChecks: analysis.existenceChecks.map(item => encoder.usage(item))
        })
    }

    static shape (analysis: StructShapeAnalysis): EncodedShape {
        const encoder = new FieldAnalysisResponseEncoder(analysis)
        // Reserve IDs for sampled contexts and candidates before any count-only source.
        const uris = new Set<string>()
        const collect = (fields: StructShapeAnalysis['fields']): void => {
            for (const field of Object.values(fields)) {
                for (const sites of [field.producers, field.readers, field.existenceChecks]) {
                    for (const site of sites) uris.add(site.uri)
                }
                collect(field.children)
            }
        }
        collect(analysis.fields)
        for (const candidate of analysis.unresolvedCandidates) uris.add(candidate.uri)
        for (const uri of uris) encoder.sourceId(uri)

        return encoder.finish({
            maxDepth: analysis.maxDepth,
            truncatedByDepth: analysis.truncatedByDepth,
            fields: encoder.fields(analysis.fields)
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

    private fields (fields: StructShapeAnalysis['fields']): EncodedShape['fields'] {
        return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, {
            ...field,
            countsBySource: field.countsBySource.map(row => this.locate(row)),
            producers: field.producers.map(item => this.site(item)),
            readers: field.readers.map(item => this.site(item)),
            existenceChecks: field.existenceChecks.map(item => this.site(item)),
            children: this.fields(field.children)
        }]))
    }

    private finish<T> (payload: T): FieldResponse<D> & T {
        const { coverageCauses, unresolvedCandidateCount, unresolvedCandidates, failedFiles, skippedFiles } = this.analysis
        const response: FieldResponse<D> = {
            outcome: 'analyzed',
            workspaceScope: 'closed_world_indexed_workspace',
            query: this.query,
            sources: this.sources,
            siteContexts: this.siteContexts,
            coverageCauses,
            unresolvedCandidateCount,
            unresolvedCandidates: unresolvedCandidates.map(item => this.locate(item)),
            failedFiles,
            skippedFiles
        }
        return { ...response, ...payload }
    }
}
