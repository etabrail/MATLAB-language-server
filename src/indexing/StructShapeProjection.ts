// Copyright 2026 The MathWorks, Inc.

import { isValidMatlabFieldName } from './FieldPathExtractor'
import type { FieldOccurrence, KeyedFieldOccurrence } from './FieldOccurrences'
import type {
    AnalyzedShapeNode,
    ShapeCounts,
    StructFieldConsumption,
    StructFieldPresence,
    StructShapeSiteMode
} from './FieldVersionGraph'

export const MAX_RETURNED_SHAPE_FIELDS = 1024

export interface ProducedShapeField {
    readonly presence: Exclude<StructFieldPresence, 'never'>
    readonly sites: readonly KeyedFieldOccurrence[]
    readonly children: ReadonlyMap<string, ProducedShapeField>
    readonly truncatedByDepth: boolean
    readonly analysisLimited: boolean
    readonly unresolved: { readonly size: number }
}

export interface ConsumedShapeField {
    readonly consumed: StructFieldConsumption
    readonly hasExistenceCheck: boolean
    readonly truncatedByDepth: boolean
    readonly readers: { values: () => Iterable<FieldOccurrence> }
    readonly existenceChecks: { values: () => Iterable<FieldOccurrence> }
    readonly children: ReadonlyMap<string, ConsumedShapeField>
    readonly hasUnresolved: boolean
}

export interface ProjectedStructShape {
    readonly fields: Readonly<Record<string, AnalyzedShapeNode>>
    readonly truncatedByDepth: boolean
    readonly fieldLimitReached: boolean
}

interface ProjectedLevel {
    readonly record: Record<string, AnalyzedShapeNode>
    readonly anyPartial: boolean
}

const NO_SHAPE_SITES: readonly FieldOccurrence[] = []

function compareShapeSites (a: FieldOccurrence, b: FieldOccurrence): number {
    if (a.conditional !== b.conditional) return a.conditional ? 1 : -1
    const byUri = a.uri.localeCompare(b.uri)
    if (byUri !== 0) return byUri
    const byLine = a.range.start.line - b.range.start.line
    if (byLine !== 0) return byLine
    const byCharacter = a.range.start.character - b.range.start.character
    if (byCharacter !== 0) return byCharacter
    return a.syntaxKind.localeCompare(b.syntaxKind)
}

/** Each occurrence contributes either a site or one count for its source. */
function partitionShapeSites (
    siteMode: StructShapeSiteMode,
    producers: readonly FieldOccurrence[],
    readers: Iterable<FieldOccurrence>,
    existenceChecks: Iterable<FieldOccurrence>
): Pick<AnalyzedShapeNode, 'producers' | 'readers' | 'existenceChecks' | 'omittedBySource'> {
    const omitted = new Map<string, ShapeCounts>()
    const groups = { producers, readers, existenceChecks }
    const sample = (role: keyof typeof groups, limit: number): readonly FieldOccurrence[] => {
        const selected: FieldOccurrence[] = []
        const countOmitted = (site: FieldOccurrence): void => {
            const { uri } = site
            let row = omitted.get(uri)
            if (row == null) {
                row = { uri, producers: 0, readers: 0, existenceChecks: 0 }
                omitted.set(uri, row)
            }
            row[role]++
        }
        for (const site of groups[role]) {
            if (siteMode === 'counts') {
                countOmitted(site)
                continue
            }
            let low = 0
            let high = selected.length
            while (low < high) {
                const mid = (low + high) >>> 1
                if (compareShapeSites(site, selected[mid]) < 0) {
                    high = mid
                } else {
                    low = mid + 1
                }
            }
            if (low >= limit) {
                countOmitted(site)
                continue
            }
            const displaced = selected.length === limit ? selected.pop() : undefined
            selected.splice(low, 0, site)
            if (displaced != null) {
                countOmitted(displaced)
            }
        }
        return siteMode === 'sampled' ? selected : NO_SHAPE_SITES
    }
    const sites = {
        producers: sample('producers', 3),
        readers: sample('readers', 3),
        existenceChecks: sample('existenceChecks', 2)
    }
    if (omitted.size === 0) return sites
    const omittedBySource = Array.from(omitted.values()).sort((a, b) => a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0)
    return { ...sites, omittedBySource }
}

/** Project analyzed producer and consumer field trees to the requested depth and response node limit. */
export class StructShapeProjection {
    private fieldCount = 0
    private fieldLimitReached = false
    private truncatedByDepth = false
    private readonly producedPartialMemo = new Map<ReadonlyMap<string, ProducedShapeField>, boolean>()
    private readonly consumedPartialMemo = new Map<ReadonlyMap<string, ConsumedShapeField>, boolean>()

    private constructor (
        private readonly maxDepth: number,
        private readonly siteMode: StructShapeSiteMode
    ) {}

    static project (
        producedFields: ReadonlyMap<string, ProducedShapeField>,
        consumedFields: ReadonlyMap<string, ConsumedShapeField>,
        maxDepth: number,
        siteMode: StructShapeSiteMode
    ): ProjectedStructShape {
        if (!Number.isInteger(maxDepth) || maxDepth < 1) {
            throw new RangeError(`maxDepth must be a positive integer, got ${maxDepth}`)
        }
        const projection = new StructShapeProjection(maxDepth, siteMode)
        const { record } = projection.projectLevel(producedFields, consumedFields, 1)
        return {
            fields: record,
            truncatedByDepth: projection.truncatedByDepth,
            fieldLimitReached: projection.fieldLimitReached
        }
    }

    private hasValidFields (fields: ReadonlyMap<string, unknown> | undefined): boolean {
        if (fields == null || fields.size === 0) return false
        for (const key of fields.keys()) {
            if (isValidMatlabFieldName(key)) return true
        }
        return false
    }

    private hasPartialProducedDescendant (children: ReadonlyMap<string, ProducedShapeField> | undefined): boolean {
        if (children == null || children.size === 0) return false
        const rootCached = this.producedPartialMemo.get(children)
        if (rootCached != null) return rootCached

        const visited = new Set<ReadonlyMap<string, ProducedShapeField>>([children])
        const parentOf = new Map<ReadonlyMap<string, ProducedShapeField>, ReadonlyMap<string, ProducedShapeField>>()
        const stack: Array<ReadonlyMap<string, ProducedShapeField>> = [children]

        const markWitnessChain = (node: ReadonlyMap<string, ProducedShapeField>): void => {
            let cur: ReadonlyMap<string, ProducedShapeField> | undefined = node
            while (cur != null) {
                this.producedPartialMemo.set(cur, true)
                cur = parentOf.get(cur)
            }
        }

        while (stack.length > 0) {
            const current = stack.pop() as ReadonlyMap<string, ProducedShapeField>
            for (const [key, field] of current) {
                if (!isValidMatlabFieldName(key)) continue
                if (field.analysisLimited || field.unresolved.size > 0) {
                    markWitnessChain(current)
                    return true
                }
                const next = field.children
                if (next.size === 0) continue
                const nextCached = this.producedPartialMemo.get(next)
                if (nextCached === true) {
                    markWitnessChain(current)
                    return true
                }
                if (nextCached === false || visited.has(next)) continue
                visited.add(next)
                parentOf.set(next, current)
                stack.push(next)
            }
        }

        for (const node of visited) {
            this.producedPartialMemo.set(node, false)
        }
        return false
    }

    private hasPartialConsumedDescendant (children: ReadonlyMap<string, ConsumedShapeField> | undefined): boolean {
        if (children == null || children.size === 0) return false
        const rootCached = this.consumedPartialMemo.get(children)
        if (rootCached != null) return rootCached

        const visited = new Set<ReadonlyMap<string, ConsumedShapeField>>([children])
        const parentOf = new Map<ReadonlyMap<string, ConsumedShapeField>, ReadonlyMap<string, ConsumedShapeField>>()
        const stack: Array<ReadonlyMap<string, ConsumedShapeField>> = [children]

        const markWitnessChain = (node: ReadonlyMap<string, ConsumedShapeField>): void => {
            let cur: ReadonlyMap<string, ConsumedShapeField> | undefined = node
            while (cur != null) {
                this.consumedPartialMemo.set(cur, true)
                cur = parentOf.get(cur)
            }
        }

        while (stack.length > 0) {
            const current = stack.pop() as ReadonlyMap<string, ConsumedShapeField>
            for (const [key, field] of current) {
                if (!isValidMatlabFieldName(key)) continue
                if (field.hasUnresolved) {
                    markWitnessChain(current)
                    return true
                }
                const next = field.children
                if (next.size === 0) continue
                const nextCached = this.consumedPartialMemo.get(next)
                if (nextCached === true) {
                    markWitnessChain(current)
                    return true
                }
                if (nextCached === false || visited.has(next)) continue
                visited.add(next)
                parentOf.set(next, current)
                stack.push(next)
            }
        }

        for (const node of visited) {
            this.consumedPartialMemo.set(node, false)
        }
        return false
    }

    private projectLevel (
        pMap: ReadonlyMap<string, ProducedShapeField> | undefined,
        cMap: ReadonlyMap<string, ConsumedShapeField> | undefined,
        depth: number
    ): ProjectedLevel {
        const keySet = new Set<string>()
        if (pMap != null) {
            for (const k of pMap.keys()) keySet.add(k)
        }
        if (cMap != null) {
            for (const k of cMap.keys()) keySet.add(k)
        }
        const sortedKeys = Array.from(keySet).filter(isValidMatlabFieldName).sort()
        const record: Record<string, AnalyzedShapeNode> = {}
        let anyPartial = false

        for (const k of sortedKeys) {
            if (this.fieldCount >= MAX_RETURNED_SHAPE_FIELDS) {
                this.fieldLimitReached = true
                anyPartial = true
                break
            }
            this.fieldCount += 1

            const pf = pMap?.get(k)
            const cf = cMap?.get(k)
            const hasChildren = this.hasValidFields(pf?.children) || this.hasValidFields(cf?.children)
            let children: Readonly<Record<string, AnalyzedShapeNode>> = {}
            let childAnyPartial = false
            let hidden = false

            if (depth >= this.maxDepth) {
                if (hasChildren) {
                    hidden = true
                    this.truncatedByDepth = true
                    childAnyPartial =
                        this.hasPartialProducedDescendant(pf?.children) ||
                        this.hasPartialConsumedDescendant(cf?.children)
                }
            } else if (hasChildren) {
                const childRes = this.projectLevel(pf?.children, cf?.children, depth + 1)
                children = childRes.record
                childAnyPartial = childRes.anyPartial
            }

            const produced: StructFieldPresence = pf?.presence ?? 'never'
            const consumed: StructFieldConsumption = cf?.consumed ?? 'never'
            const hasExistenceCheck = cf?.hasExistenceCheck === true
            const nodeTruncated = hidden || pf?.truncatedByDepth === true || cf?.truncatedByDepth === true
            if (nodeTruncated) {
                this.truncatedByDepth = true
            }

            const rawProducers = produced === 'never' ? [] : (pf?.sites.map(entry => entry.occurrence) ?? [])
            const rawReaders = consumed === 'never' ? [] : (cf?.readers.values() ?? [])
            const rawChecks = !hasExistenceCheck ? [] : (cf?.existenceChecks.values() ?? [])

            const nodeHasProducedPartial = pf != null && (pf.analysisLimited || pf.unresolved.size > 0)
            const nodeHasConsumedPartial = cf?.hasUnresolved === true
            const nodeStatus =
                nodeHasProducedPartial || nodeHasConsumedPartial || childAnyPartial
                    ? 'partial'
                    : 'complete'
            if (nodeStatus === 'partial') {
                anyPartial = true
            }

            Object.defineProperty(record, k, {
                value: {
                    produced,
                    consumed,
                    hasExistenceCheck,
                    status: nodeStatus,
                    ...(nodeTruncated ? { truncatedByDepth: true } : {}),
                    ...partitionShapeSites(this.siteMode, rawProducers, rawReaders, rawChecks),
                    children
                },
                enumerable: true,
                writable: true,
                configurable: true
            })
        }

        return { record, anyPartial }
    }
}
