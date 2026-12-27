// Copyright 2026 The MathWorks, Inc.

import { SymbolKind } from 'vscode-languageserver'
import { MultiBoundSourceGuard } from './MatlabNavigationSession'
import { TestImpactParams } from '../providers/navigation/MatlabNavigationProtocol'
import { ImpactNode, compareImpactNodes } from './TestImpactNodes'
import { TestImpactReport } from './TestImpactReport'
import { TestImpactSeeds } from './TestImpactSeeds'
import { TestImpactGraph } from './TestImpactGraph'

const EXPANDABLE_SUBTYPE_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Method,
    SymbolKind.Property
])

interface Visit {
    readonly node: ImpactNode
    readonly depth: number
    readonly parent?: Visit
}

function selectionChain (visit: Visit): ImpactNode[] {
    const chain: ImpactNode[] = []
    for (let step: Visit | undefined = visit; step != null; step = step.parent) {
        chain.push(step.node)
    }
    return chain.reverse()
}

/** Visit all roots before their callers. First visits give the shortest chains. */
export class TestImpactTraversal {
    private readonly visited = new Map<string, ImpactNode>()
    private readonly queue: Visit[] = []

    constructor (
        private readonly params: TestImpactParams,
        private readonly guard: Pick<MultiBoundSourceGuard, 'throwIfCancelled'>,
        private readonly report: TestImpactReport
    ) {}

    get size (): number {
        return this.visited.size
    }

    seed (resolver: TestImpactSeeds): void {
        for (const [seedIndex, seed] of this.params.seeds.entries()) {
            this.guard.throwIfCancelled()
            let capped = false
            for (const root of resolver.resolve(seed, seedIndex)) {
                const node = this.enqueue(root)
                if (node == null) {
                    capped = true
                } else {
                    this.report.addRoot(seedIndex, node)
                }
            }
            if (capped) this.report.addGap({ stage: 'budget', code: 'max_nodes_reached', seedIndex })
        }
    }

    private enqueue (node: ImpactNode, parent?: Visit): ImpactNode | null {
        const existing = this.visited.get(node.key)
        if (existing != null) return existing
        if (this.size >= this.params.maxNodes) return null
        this.visited.set(node.key, node)
        this.queue.push({ node, parent, depth: parent == null ? 0 : parent.depth + 1 })
        return node
    }

    private expand (parent: Visit, candidates: ImpactNode[]): void {
        for (const node of candidates.sort(compareImpactNodes)) {
            if (this.enqueue(node, parent) == null) {
                this.report.addGap({ stage: 'budget', code: 'max_nodes_reached', entity: parent.node })
                break
            }
        }
    }

    private canExpand (visit: Visit, entity: ImpactNode): boolean {
        if (visit.depth < this.params.maxDepth) return true
        this.report.addGap({ stage: 'budget', code: 'max_depth_reached', entity })
        return false
    }

    async trace (graph: TestImpactGraph): Promise<void> {
        const expandedSuites = new Set<string>()
        for (const visit of this.queue) {
            this.guard.throwIfCancelled()
            const { node } = visit
            const match = graph.classify(node)
            if (match != null) {
                this.report.select({ ...match, chain: selectionChain(visit) })
                const suite = match.suiteNode
                if (match.sealed == null || match.sealed === true || expandedSuites.has(suite.key)) continue
                if (match.sealed === 'unknown') {
                    this.report.addGap({ stage: 'classification', code: 'unknown_class_attribute', entity: suite })
                }
                if (this.canExpand(visit, suite)) {
                    this.guard.throwIfCancelled()
                    // Class lookup returns every descendant. The first visit has the shortest chain.
                    const descendants = await graph.implementations(suite, node)
                    expandedSuites.add(suite.key)
                    for (const descendant of descendants) expandedSuites.add(descendant.key)
                    this.expand(visit, descendants)
                }
                continue
            }

            const { entityKind, symbolKind } = node.entity
            if (entityKind === 'file' || entityKind === 'section' || symbolKind === SymbolKind.File ||
                symbolKind === SymbolKind.Module || symbolKind === SymbolKind.Event) {
                this.report.addGap({ stage: 'references', code: 'unsupported_symbol', entity: node })
                continue
            }
            if (!this.canExpand(visit, node)) continue

            this.expand(visit, await graph.callers(node))
            if (EXPANDABLE_SUBTYPE_KINDS.has(symbolKind)) {
                this.guard.throwIfCancelled()
                this.expand(visit, await graph.implementations(node, node))
            }
        }
    }
}
