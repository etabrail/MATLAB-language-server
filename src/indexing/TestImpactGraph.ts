// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import { ClassHierarchyIndex } from './ClassHierarchyIndex'
import type { PreparedFile } from './ReferenceFiles'
import type { CrossFileReferencesDependencies } from './ReferenceSearchTypes'
import { runSingleCrossFileReferencesAttempt } from './CrossFileReferenceEngine'
import { evaluateImplementations, ImplementationDependencies } from './ImplementationEngine'
import { materializeExactSymbolEntityForLocation } from './MatlabDefinitionResolver'
import {
    ConsistencyInvalidatedError,
    createPhysicalOwnerResolver,
    NavigationReadTracker,
    PhysicalOwnerResolution
} from './MatlabNavigationSession'
import { classifyTestDeclaration, MatlabTestSelectionKind } from './MatlabTestSemantics'
import { RequestType } from './SymbolSearchService'
import { WorkspaceAnalysisSnapshot } from './WorkspaceAnalysisSnapshot'
import { WorkspaceIndexState } from './WorkspaceIndexer'
import { Settings } from '../lifecycle/ConfigurationManager'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import { ImpactNode, makeImpactNode, materializeClassNode, materializeFileNode } from './TestImpactNodes'
import { TestImpactReport } from './TestImpactReport'

function snapshotsMatch (outer: WorkspaceAnalysisSnapshot, inner: WorkspaceAnalysisSnapshot): boolean {
    if (
        outer.workspaceEpoch !== inner.workspaceEpoch ||
        outer.mutationEpoch !== inner.mutationEpoch ||
        outer.indexContentRevision !== inner.indexContentRevision ||
        outer.pathEpoch !== inner.pathEpoch ||
        outer.resolverCacheEpoch !== inner.resolverCacheEpoch ||
        outer.openFiles.size !== inner.openFiles.size
    ) {
        return false
    }
    for (const [key, rec] of outer.openFiles.entries()) {
        const other = inner.openFiles.get(key)
        if (other == null || other.version !== rec.version || other.generation !== rec.generation) {
            return false
        }
    }
    return true
}

interface ImpactWorkspace extends ImplementationDependencies {
    readonly trackedView: NavigationReadTracker
    readonly classHierarchyIndex: ClassHierarchyIndex
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly workspace: WorkspaceIndexState
    readonly config: Settings
}

export interface TestMatch {
    readonly suiteNode: ImpactNode
    readonly kind: MatlabTestSelectionKind
    readonly procedure?: string
    readonly runnable: boolean
    readonly sealed?: boolean | 'unknown'
}

/** Bind reference, implementation and test lookups to the same index revision. */
export class TestImpactGraph {
    private readonly preparedFiles = new Map<string, PreparedFile>()
    private readonly ownerResolversByKey = new Map<string, (range: Range) => PhysicalOwnerResolution>()

    constructor (private readonly deps: ImpactWorkspace, private readonly report: TestImpactReport) {}

    classify (node: ImpactNode): TestMatch | null {
        const { trackedView: tracker, classHierarchyIndex: hierarchy } = this.deps
        const entry = tracker.getEntry(node.uri)
        if (entry == null) return null
        const physical = tracker.getPhysicalFile(node.uri)
        const classification = classifyTestDeclaration({
            entry,
            sourceIndex: physical?.sourceIndex ?? null,
            symbolKind: node.entity.symbolKind,
            selectionPosition: node.entity.selectionRange.start,
            symbolName: node.entity.name,
            hierarchy
        })

        for (const gap of classification.gaps) {
            const anchor = gap.uri == null ? { entity: node } : { uri: toCanonicalFileUri(gap.uri) }
            this.report.addGap({ stage: 'classification', code: gap.code, ...anchor })
        }
        const { match } = classification
        if (match == null) return null
        const suiteNode = match.suiteClassNode != null
            ? (materializeClassNode(match.suiteClassNode.defUri, tracker) ?? node)
            : (materializeFileNode(match.suiteUri, tracker) ?? node)
        const sealed = match.kind === 'unittest_class' || match.kind === 'unittest_method'
            ? match.suiteClassNode?.attributes.isEffectivelySealed
            : undefined
        return { suiteNode, kind: match.kind, procedure: match.procedure, runnable: match.runnable, sealed }
    }

    private getOwnerResolver (uri: string): (range: Range) => PhysicalOwnerResolution {
        const { trackedView: tracker } = this.deps
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        let resolver = this.ownerResolversByKey.get(key)
        if (resolver == null) {
            const entry = tracker.getEntry(canonicalUri)
            if (entry == null) {
                resolver = () => ({ kind: 'unresolved', issue: 'source_unavailable' })
            } else {
                resolver = createPhysicalOwnerResolver(canonicalUri, entry, tracker.getPhysicalFile(canonicalUri))
            }
            this.ownerResolversByKey.set(key, resolver)
        }
        return resolver
    }

    async callers (node: ImpactNode): Promise<ImpactNode[]> {
        const { workspace: wsState, config, snapshot } = this.deps
        const refDeps: CrossFileReferencesDependencies = {
            ...this.deps,
            requestType: RequestType.References,
            preparedFiles: this.preparedFiles
        }
        const refOutcome = await runSingleCrossFileReferencesAttempt(
            node.uri,
            node.entity.selectionRange.start,
            refDeps,
            {
                includeContentHashes: false,
                preparedWorkspace: wsState,
                preparedConfig: config,
                preparedPathEpoch: snapshot.pathEpoch
            }
        )

        if (refOutcome.kind === 'invalidated') {
            throw new ConsistencyInvalidatedError(refOutcome.reason)
        }
        if (!snapshotsMatch(snapshot, refOutcome.snapshot)) {
            throw new ConsistencyInvalidatedError('Workspace snapshot drifted during cross-file reference lookup.')
        }

        if (refOutcome.kind === 'noPositionTarget' || refOutcome.kind === 'unsupported') {
            this.report.addGap({ stage: 'references', code: 'unsupported_symbol', entity: node })
            return []
        }

        this.report.recordReferenceSearch()
        const { coverage, occurrences } = refOutcome
        if (coverage.discoveryError != null) this.report.limit('workspace_discovery')
        this.report.recordFiles(coverage)
        for (const cand of coverage.unresolvedCandidates ?? []) {
            this.report.addGap({ stage: 'references', code: 'unresolved_candidate', uri: toCanonicalFileUri(cand.uri) })
        }

        const retained = occurrences.filter({ includeDeclaration: false, includeImports: false })
        const callerNodes: ImpactNode[] = []
        for (const occ of retained) {
            const occUri = toCanonicalFileUri(occ.location.uri)
            const owner = this.getOwnerResolver(occUri)(occ.location.range)
            if (owner.kind === 'unresolved') {
                this.report.addGap({
                    stage: 'references',
                    code: 'unresolved_owner',
                    uri: occUri
                })
                continue
            }
            callerNodes.push(makeImpactNode(owner.entity))
        }
        return callerNodes
    }

    async implementations (targetNode: ImpactNode, originNode: ImpactNode): Promise<ImpactNode[]> {
        const { workspace, config, snapshot, trackedView: tracker } = this.deps
        const evalOutcome = await evaluateImplementations(
            targetNode.uri,
            targetNode.entity.selectionRange.start,
            workspace,
            config,
            snapshot.pathEpoch,
            snapshot,
            this.deps
        )
        this.report.recordFiles(evalOutcome.diagnostics)
        for (const unresolved of evalOutcome.diagnostics.unresolvedSuperclasses) {
            this.report.addGap({
                stage: 'implementations',
                code: 'unresolved_superclass',
                uri: toCanonicalFileUri(unresolved.subclassUri)
            })
        }
        for (const cycle of evalOutcome.diagnostics.cycles) {
            if (cycle.uris.length === 0) {
                this.report.addGap({
                    stage: 'implementations',
                    code: 'hierarchy_cycle'
                })
            } else {
                for (const rawCycleUri of cycle.uris) {
                    this.report.addGap({
                        stage: 'implementations',
                        code: 'hierarchy_cycle',
                        uri: toCanonicalFileUri(rawCycleUri)
                    })
                }
            }
        }

        if (evalOutcome.outcome === 'unsupported') {
            if (evalOutcome.disposition !== 'inapplicable') {
                this.report.addGap({
                    stage: 'implementations',
                    code: 'unsupported_implementation',
                    entity: originNode
                })
            }
            return []
        }

        for (const lim of evalOutcome.limitations) {
            this.report.limit(lim)
        }
        if (evalOutcome.unverifiedReasons.length > 0) {
            this.report.addGap({
                stage: 'implementations',
                code: 'unverified_implementation',
                entity: originNode
            })
        }

        const materialized: ImpactNode[] = []
        for (const site of evalOutcome.sites) {
            const siteUri = toCanonicalFileUri(site.location.uri)
            const siteEntity = materializeExactSymbolEntityForLocation(
                site.location,
                tracker.getPhysicalFile(siteUri),
                { expectedKinds: site.expectedKinds, allowSection: false }
            )
            if (siteEntity == null || siteEntity.entityKind !== 'symbol') {
                this.report.limit('unverified_implementation')
                this.report.addGap({
                    stage: 'implementations',
                    code: 'unverified_implementation',
                    uri: siteUri
                })
                continue
            }
            materialized.push(makeImpactNode(siteEntity))
        }

        return materialized
    }
}
