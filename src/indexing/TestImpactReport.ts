// Copyright 2026 The MathWorks, Inc.

import { ConsistencyInvalidatedError, NavigationReadTracker } from './MatlabNavigationSession'
import { MatlabTestSelectionKind } from './MatlabTestSemantics'
import { NavigationFileBuilder } from './NavigationFileBuilder'
import {
    TestImpactGap,
    TestImpactGapBase,
    TestImpactLimitation,
    TestImpactResult,
    TestImpactSeedResult,
    TestImpactSelection
} from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { ImpactNode, compareStrings } from './TestImpactNodes'

interface PendingSelection {
    readonly suiteNode: ImpactNode
    readonly kind: MatlabTestSelectionKind
    readonly procedure?: string
    readonly runnable: boolean
    readonly chain: readonly ImpactNode[]
}

interface PendingGap extends TestImpactGapBase {
    readonly seedIndex?: number
    readonly entity?: ImpactNode
    readonly uri?: string
}

/** Collect evidence during one attempt and assign entity IDs only to returned nodes. */
export class TestImpactReport {
    private readonly failed = new Map<string, string>()
    private readonly skipped = new Map<string, string>()
    private readonly gaps = new Map<string, PendingGap>()
    private readonly selections = new Map<string, PendingSelection>()
    private readonly limitations = new Set<TestImpactLimitation>()
    private readonly roots: ImpactNode[][]
    private analyzedNonTestCount = 0

    constructor (seedCount: number) {
        this.roots = Array.from({ length: seedCount }, () => [])
    }

    recordFiles (files: { failedFiles?: readonly string[], skippedFiles?: readonly string[] }): void {
        for (const uri of files.failedFiles ?? []) {
            const canonical = toCanonicalFileUri(uri)
            const key = canonicalFileKey(canonical)
            if (!this.failed.has(key)) this.failed.set(key, canonical)
            this.skipped.delete(key)
        }
        for (const uri of files.skippedFiles ?? []) {
            const canonical = toCanonicalFileUri(uri)
            const key = canonicalFileKey(canonical)
            if (!this.failed.has(key) && !this.skipped.has(key)) this.skipped.set(key, canonical)
        }
    }

    get fileDiagnostics (): { failedFiles: string[], skippedFiles: string[] } {
        return {
            failedFiles: Array.from(this.failed.values()).sort(compareStrings),
            skippedFiles: Array.from(this.skipped.values()).sort(compareStrings)
        }
    }

    indexingFailure (limitation: 'indexing_failed' | 'indexing_timeout'): TestImpactResult {
        return {
            outcome: 'analyzed',
            files: [],
            seedResults: this.roots.map((_, seedIndex) => ({ seedIndex, rootIds: [] })),
            selections: [],
            visitedSymbolCount: 0,
            analyzedNonTestCount: 0,
            gaps: [],
            limitations: [limitation],
            ...this.fileDiagnostics
        }
    }

    limit (code: TestImpactLimitation): void {
        this.limitations.add(code)
    }

    addGap (gap: PendingGap): void {
        const anchorKey = gap.seedIndex != null
            ? `seed:${gap.seedIndex}`
            : (gap.entity != null ? `ent:${gap.entity.key}` : (gap.uri != null ? `uri:${canonicalFileKey(gap.uri)}` : 'none'))
        const dedupKey = `${gap.stage}|${gap.code}|${anchorKey}`
        if (!this.gaps.has(dedupKey)) this.gaps.set(dedupKey, gap)
    }

    addRoot (seedIndex: number, node: ImpactNode): void {
        this.roots[seedIndex].push(node)
    }

    recordReferenceSearch (): void {
        this.analyzedNonTestCount++
    }

    select (selection: PendingSelection): void {
        const key = `${selection.suiteNode.key}|${selection.kind}|${selection.procedure ?? ''}|${String(selection.runnable)}`
        const existing = this.selections.get(key)
        if (existing == null || selection.chain.length < existing.chain.length) {
            this.selections.set(key, selection)
        }
    }

    finish (tracker: NavigationReadTracker, visitedSymbolCount: number): TestImpactResult {
        const builder = new NavigationFileBuilder()
        const registeredIdsByNodeKey = new Map<string, string>()

        const registerNode = (node: ImpactNode): string => {
            const cached = registeredIdsByNodeKey.get(node.key)
            if (cached != null) {
                return cached
            }
            const entry = tracker.getEntry(node.uri)
            const source = builder.pinSource(node.uri, entry)
            const id = source != null ? builder.addEntity(node.entity, source) : null
            if (id == null) {
                throw new ConsistencyInvalidatedError(`Committed source evidence missing while finalizing "${node.uri}".`)
            }
            registeredIdsByNodeKey.set(node.key, id)
            return id
        }

        const seedResults: TestImpactSeedResult[] = this.roots.map((roots, seedIndex) => {
            const ids: string[] = []
            const seenIds = new Set<string>()
            for (const root of roots) {
                const id = registerNode(root)
                if (!seenIds.has(id)) {
                    seenIds.add(id)
                    ids.push(id)
                }
            }
            return { seedIndex, rootIds: ids }
        })

        const sortedSelections = Array.from(this.selections.values()).sort((a, b) => {
            const distCmp = (a.chain.length - 1) - (b.chain.length - 1)
            if (distCmp !== 0) return distCmp
            if (a.suiteNode.uri !== b.suiteNode.uri) return compareStrings(a.suiteNode.uri, b.suiteNode.uri)
            const procCmp = compareStrings(a.procedure ?? '', b.procedure ?? '')
            if (procCmp !== 0) return procCmp
            return compareStrings(a.kind, b.kind)
        })

        const selections: TestImpactSelection[] = sortedSelections.map(sel => {
            const suiteId = registerNode(sel.suiteNode)
            const chainIds = sel.chain.map(n => registerNode(n))
            if (sel.kind === 'unittest_method') {
                return {
                    suiteId,
                    kind: 'unittest_method',
                    procedure: sel.procedure ?? sel.chain[sel.chain.length - 1].entity.name,
                    runnable: sel.runnable,
                    chainIds
                }
            }
            return {
                suiteId,
                kind: sel.kind,
                runnable: sel.runnable,
                chainIds
            }
        })

        const gaps: TestImpactGap[] = Array.from(this.gaps.values()).map(gap => {
            if (gap.seedIndex != null) {
                return {
                    stage: gap.stage,
                    code: gap.code,
                    seedIndex: gap.seedIndex
                }
            }
            if (gap.entity != null) {
                return {
                    stage: gap.stage,
                    code: gap.code,
                    entityId: registerNode(gap.entity)
                }
            }
            if (gap.uri != null) {
                return {
                    stage: gap.stage,
                    code: gap.code,
                    uri: toCanonicalFileUri(gap.uri)
                }
            }
            return {
                stage: gap.stage,
                code: gap.code
            }
        })

        return {
            outcome: 'analyzed',
            files: builder.buildFiles(),
            seedResults,
            selections,
            visitedSymbolCount,
            analyzedNonTestCount: this.analyzedNonTestCount,
            gaps,
            limitations: Array.from(this.limitations).sort(compareStrings),
            ...this.fileDiagnostics
        }
    }
}
