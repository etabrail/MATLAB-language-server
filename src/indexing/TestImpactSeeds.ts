// Copyright 2026 The MathWorks, Inc.

import { SymbolKind } from 'vscode-languageserver'
import { buildEntityFromFlattenedNode } from './MatlabDefinitionResolver'
import { NavigationReadTracker, PreparedMultiSeedFile } from './MatlabNavigationSession'
import MatlabSymbolCatalog, { CatalogSymbolRecord } from './MatlabSymbolCatalog'
import { classifyMatlabFileKind, isTestNamedScript } from './MatlabTestSemantics'
import { TestImpactSeed } from '../providers/navigation/MatlabNavigationProtocol'
import { toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { areRangesEqual } from '../utils/RangeUtils'
import { ImpactNode, makeImpactNode, materializeFileNode } from './TestImpactNodes'
import { TestImpactReport } from './TestImpactReport'

const SEEDABLE_SYMBOL_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Struct,
    SymbolKind.Enum,
    SymbolKind.EnumMember,
    SymbolKind.Function,
    SymbolKind.Method,
    SymbolKind.Constructor,
    SymbolKind.Property,
    SymbolKind.Field,
    SymbolKind.Constant,
    SymbolKind.Variable
])

const DESCENDABLE_CONTAINER_KINDS: ReadonlySet<SymbolKind> = new Set([
    SymbolKind.Class,
    SymbolKind.Interface,
    SymbolKind.Struct,
    SymbolKind.Module,
    SymbolKind.Namespace,
    SymbolKind.Package,
    SymbolKind.Enum
])

function materializeCatalogRecord (
    record: CatalogSymbolRecord,
    uri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(uri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    const matched = physical.symbols.find(flat =>
        flat.leaf.symbol.kind === record.kind &&
        areRangesEqual(flat.leaf.symbol.selectionRange, record.selectionRange) &&
        flat.namePath === record.namePath
    ) ?? physical.symbols.find(flat =>
        flat.leaf.symbol.kind === record.kind &&
        areRangesEqual(flat.leaf.symbol.selectionRange, record.selectionRange)
    )
    if (matched == null) {
        return null
    }
    return makeImpactNode(buildEntityFromFlattenedNode(canonicalUri, matched))
}

/** Resolve a named physical declaration or the logical members of a seed file. */
export class TestImpactSeeds {
    private readonly sources: ReadonlyMap<number, PreparedMultiSeedFile>

    constructor (
        prepared: readonly PreparedMultiSeedFile[],
        private readonly catalog: MatlabSymbolCatalog,
        private readonly tracker: NavigationReadTracker,
        private readonly report: TestImpactReport
    ) {
        this.sources = new Map(prepared.map(source => [source.sourceId, source]))
    }

    resolve (seed: TestImpactSeed, seedIndex: number): ImpactNode[] {
        const source = this.sources.get(seed.sourceId)
        if (source == null) return []
        const { canonicalUri, fileKey, status } = source
        if (status === 'failed') {
            this.report.recordFiles({ failedFiles: [canonicalUri] })
            this.report.addGap({ stage: 'seed', code: 'seed_failed', seedIndex })
            return []
        }
        if (status === 'skippedSizeLimit') {
            this.report.recordFiles({ skippedFiles: [canonicalUri] })
            this.report.addGap({ stage: 'seed', code: 'seed_skipped_size_limit', seedIndex })
            return []
        }

        const roots = this.catalogRoots(seed, fileKey)
        if (seed.kind === 'name') {
            if (roots.size === 0) this.report.addGap({ stage: 'seed', code: 'unresolved_seed', seedIndex })
            return Array.from(roots.values())
        }

        const entry = this.tracker.getEntry(canonicalUri)
        const physical = this.tracker.getPhysicalFile(canonicalUri)
        const fileKind = entry != null ? classifyMatlabFileKind(entry, physical?.sourceIndex ?? null) : 'empty'
        if (fileKind === 'script') {
            if (isTestNamedScript(canonicalUri)) {
                const file = materializeFileNode(canonicalUri, this.tracker)
                if (file != null && !roots.has(file.key)) return [file, ...roots.values()]
            } else {
                this.report.addGap({ stage: 'seed', code: 'unsupported_script', seedIndex })
            }
        } else if (roots.size === 0) {
            this.report.addGap({ stage: 'seed', code: 'no_symbols_in_file', seedIndex })
        }
        return Array.from(roots.values())
    }

    private catalogRoots (seed: TestImpactSeed, rootFileKey: string): Map<string, ImpactNode> {
        const query = this.catalog.query({
            scopeKind: 'file',
            rootFileKey,
            view: seed.kind === 'name' ? 'physical' : 'logical',
            selector: seed.kind === 'name' ? seed.selector : { kind: 'all', topLevelOnly: true },
            depth: seed.kind === 'name' ? 0 : 2
        })
        const records = new Map<string, { record: CatalogSymbolRecord, uri: string }>()
        for (const file of query.files) {
            for (const record of file.symbols) {
                records.set(record.id, { record, uri: file.revision.uri })
            }
        }

        const roots = new Map<string, ImpactNode>()
        const pending = new Set(query.matchedRootIds)
        for (const id of pending) {
            const found = records.get(id)
            if (found == null) continue
            const { record, uri } = found
            if (seed.kind === 'name' || SEEDABLE_SYMBOL_KINDS.has(record.kind)) {
                const root = materializeCatalogRecord(record, uri, this.tracker)
                if (root != null && !roots.has(root.key)) roots.set(root.key, root)
            }
            if (seed.kind === 'file' && DESCENDABLE_CONTAINER_KINDS.has(record.kind)) {
                for (const child of record.childIds ?? []) pending.add(child)
            }
        }
        return roots
    }
}
