// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import { externalTargetKey } from '../providers/navigation/ExternalTarget'
import {
    AmbiguityCode,
    normalizeAmbiguityCodes
} from '../providers/navigation/MatlabNavigationProtocol'
import type {
    CallSite,
    DefinitionCandidateV6,
    ObservedCallSite,
    OutgoingCallee,
    OutgoingCallUnresolvedKind,
    OutgoingIssue,
    ProvenCallEdge,
    ResolvedCallSite,
    UnresolvedCallSite
} from '../providers/navigation/MatlabNavigationProtocol'

interface MutableResolvedSite {
    readonly range: Range
    readonly expression: string
    readonly kind: 'resolved'
    readonly edges: ProvenCallEdge[]
    readonly edgeKeys: Set<string>
}

interface MutableUnresolvedSiteBase {
    readonly range: Range
    readonly expression: string
    readonly kind: 'unresolved'
    readonly candidates: DefinitionCandidateV6[]
    readonly candidateKeys: Set<string>
}

type MutableUnresolvedSite = MutableUnresolvedSiteBase & (
    | {
        readonly issue: 'ambiguous'
        ambiguityCodes: AmbiguityCode[]
        readonly reason?: never
    }
    | {
        readonly issue: Exclude<OutgoingCallUnresolvedKind, 'ambiguous'>
        readonly reason: string
        readonly ambiguityCodes?: never
    }
)

type MutableSiteEntry = MutableResolvedSite | MutableUnresolvedSite

function occurrenceKey (range: Range, expression: string): string {
    return `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}:${expression}`
}

function edgeIdentityKey (edge: ProvenCallEdge): string {
    const callee = edge.kind === 'entity'
        ? ['entity', edge.entityId]
        : ['external', externalTargetKey(edge.externalTarget)]
    return JSON.stringify([callee, edge.edgeKind, edge.isVirtualDispatch])
}

function candidateIdentityKey (candidate: DefinitionCandidateV6): string {
    if (candidate.kind === 'local') {
        return JSON.stringify(['local', candidate.entityId])
    }
    if (candidate.kind === 'external') {
        return JSON.stringify(['external', externalTargetKey(candidate.externalTarget)])
    }
    return JSON.stringify(['label', candidate.label])
}

function candidateIssueIdentity (candidate: DefinitionCandidateV6): readonly unknown[] {
    if (candidate.kind === 'local') {
        return ['local', candidate.label, candidate.entityId]
    }
    if (candidate.kind === 'external') {
        const target = candidate.externalTarget
        return [
            'external',
            candidate.label,
            target.origin,
            target.qualifiedName,
            target.kind,
            target.origin === 'file' ? target.uri : null
        ]
    }
    return ['label', candidate.label]
}

function issueIdentityKey (issue: OutgoingIssue): string {
    const candidates = issue.candidates.map(candidateIssueIdentity)
    return issue.issue === 'ambiguous'
        ? JSON.stringify([issue.issue, issue.ambiguityCodes, candidates])
        : JSON.stringify([issue.issue, issue.reason, candidates])
}

function edgeToCandidate (
    edge: ProvenCallEdge,
    labelForEntity?: (entityId: string) => string
): DefinitionCandidateV6 {
    if (edge.kind === 'entity') {
        return {
            kind: 'local',
            label: labelForEntity != null ? labelForEntity(edge.entityId) : edge.entityId,
            entityId: edge.entityId
        }
    }
    return {
        kind: 'external',
        label: edge.externalTarget.qualifiedName,
        externalTarget: edge.externalTarget
    }
}

function cloneRange (range: Range): Range {
    return Range.create(
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character
    )
}

function compareSites (a: MutableSiteEntry, b: MutableSiteEntry): number {
    if (a.range.start.line !== b.range.start.line) {
        return a.range.start.line - b.range.start.line
    }
    if (a.range.start.character !== b.range.start.character) {
        return a.range.start.character - b.range.start.character
    }
    if (a.range.end.line !== b.range.end.line) {
        return a.range.end.line - b.range.end.line
    }
    if (a.range.end.character !== b.range.end.character) {
        return a.range.end.character - b.range.end.character
    }
    if (a.expression < b.expression) {
        return -1
    }
    if (a.expression > b.expression) {
        return 1
    }
    return 0
}

export default class OutgoingCallSites {
    private readonly entries = new Map<string, MutableSiteEntry>()

    constructor (
        private readonly labelForEntity?: (entityId: string) => string
    ) {}

    private appendCandidate (target: MutableUnresolvedSite, candidate: DefinitionCandidateV6): void {
        const key = candidateIdentityKey(candidate)
        if (!target.candidateKeys.has(key)) {
            target.candidateKeys.add(key)
            target.candidates.push(candidate)
        }
    }

    private appendEdge (target: MutableResolvedSite, edge: ProvenCallEdge): void {
        const key = edgeIdentityKey(edge)
        if (!target.edgeKeys.has(key)) {
            target.edgeKeys.add(key)
            target.edges.push(edge)
        }
    }

    private appendProvenEdges (target: MutableUnresolvedSite, edges: readonly ProvenCallEdge[] | undefined): void {
        for (const edge of edges ?? []) {
            this.appendCandidate(target, edgeToCandidate(edge, this.labelForEntity))
        }
    }

    record (site: ObservedCallSite): void {
        const key = occurrenceKey(site.range, site.expression)
        const existing = this.entries.get(key)

        if (site.kind === 'resolved') {
            if (site.edges.length === 0) {
                throw new Error(`Resolved CallSite for "${site.expression}" must contain at least one edge.`)
            }
            if (existing == null) {
                const entry: MutableResolvedSite = {
                    range: cloneRange(site.range),
                    expression: site.expression,
                    kind: 'resolved',
                    edges: [],
                    edgeKeys: new Set<string>()
                }
                for (const edge of site.edges) {
                    this.appendEdge(entry, edge)
                }
                this.entries.set(key, entry)
                return
            }
            if (existing.kind === 'resolved') {
                for (const edge of site.edges) {
                    this.appendEdge(existing, edge)
                }
                return
            }
            // Existing site is already unresolved: never allow a resolved branch to erase
            // a failed proof; retain proven targets as candidates instead.
            for (const edge of site.edges) {
                this.appendCandidate(existing, edgeToCandidate(edge, this.labelForEntity))
            }
            return
        }

        // Incoming site is unresolved
        if (existing == null) {
            const base = {
                range: cloneRange(site.range),
                expression: site.expression,
                kind: 'unresolved' as const,
                candidates: [],
                candidateKeys: new Set<string>()
            }
            const entry: MutableUnresolvedSite = site.issue === 'ambiguous'
                ? {
                        ...base,
                        issue: 'ambiguous',
                        ambiguityCodes: normalizeAmbiguityCodes(site.ambiguityCodes)
                    }
                : {
                        ...base,
                        issue: site.issue,
                        reason: site.reason
                    }
            for (const cand of site.candidates) {
                this.appendCandidate(entry, cand)
            }
            this.appendProvenEdges(entry, site.provenEdges)
            this.entries.set(key, entry)
            return
        }

        if (existing.kind === 'unresolved') {
            let target = existing
            if (site.issue === 'ambiguous') {
                if (existing.issue === 'ambiguous') {
                    existing.ambiguityCodes.push(...site.ambiguityCodes)
                } else {
                    target = {
                        range: existing.range,
                        expression: existing.expression,
                        kind: 'unresolved',
                        issue: 'ambiguous',
                        ambiguityCodes: normalizeAmbiguityCodes(site.ambiguityCodes),
                        candidates: existing.candidates,
                        candidateKeys: existing.candidateKeys
                    }
                    this.entries.set(key, target)
                }
            }
            for (const cand of site.candidates) {
                this.appendCandidate(target, cand)
            }
            this.appendProvenEdges(target, site.provenEdges)
            return
        }

        // Existing was resolved, incoming failed proof -> downgrade to unresolved and preserve
        // both incoming candidates and previously proven edges as candidates.
        const base = {
            range: existing.range,
            expression: existing.expression,
            kind: 'unresolved' as const,
            candidates: [],
            candidateKeys: new Set<string>()
        }
        const downgraded: MutableUnresolvedSite = site.issue === 'ambiguous'
            ? {
                    ...base,
                    issue: 'ambiguous',
                    ambiguityCodes: normalizeAmbiguityCodes(site.ambiguityCodes)
                }
            : {
                    ...base,
                    issue: site.issue,
                    reason: site.reason
                }
        for (const cand of site.candidates) {
            this.appendCandidate(downgraded, cand)
        }
        this.appendProvenEdges(downgraded, site.provenEdges)
        for (const edge of existing.edges) {
            this.appendCandidate(downgraded, edgeToCandidate(edge, this.labelForEntity))
        }
        this.entries.set(key, downgraded)
    }

    finish (): { callees: OutgoingCallee[], issues: OutgoingIssue[], sites: CallSite[] } {
        if (this.entries.size === 0) {
            return { callees: [], issues: [], sites: [] }
        }

        const sorted = Array.from(this.entries.values()).sort(compareSites)
        const callees: OutgoingCallee[] = []
        const issues: OutgoingIssue[] = []
        let calleeIdByKey: Map<string, number> | undefined
        let issueIdByKey: Map<string, number> | undefined

        const internCallee = (callee: OutgoingCallee): number => {
            const ids = calleeIdByKey ??= new Map<string, number>()
            const identity = callee.kind === 'entity'
                ? ['entity', callee.entityId]
                : ['external', externalTargetKey(callee.externalTarget)]
            const key = JSON.stringify(identity)
            const existingId = ids.get(key)
            if (existingId !== undefined) {
                return existingId
            }
            const id = callees.length
            ids.set(key, id)
            callees.push(
                callee.kind === 'entity'
                    ? { kind: 'entity', entityId: callee.entityId, targetKind: callee.targetKind }
                    : { kind: 'external', externalTarget: callee.externalTarget }
            )
            return id
        }

        const internIssue = (entry: MutableUnresolvedSite): number => {
            if (entry.issue === 'ambiguous') {
                entry.ambiguityCodes = normalizeAmbiguityCodes(entry.ambiguityCodes)
            }
            const ids = issueIdByKey ??= new Map<string, number>()
            const key = issueIdentityKey(entry)
            const existingId = ids.get(key)
            if (existingId !== undefined) {
                return existingId
            }
            const id = issues.length
            ids.set(key, id)
            const candidates = [...entry.candidates]
            issues.push(
                entry.issue === 'ambiguous'
                    ? {
                            issue: 'ambiguous',
                            ambiguityCodes: entry.ambiguityCodes,
                            candidates
                        }
                    : {
                            issue: entry.issue,
                            reason: entry.reason,
                            candidates
                        }
            )
            return id
        }

        const sites = sorted.map((entry): CallSite => {
            if (entry.kind === 'resolved') {
                const resolved: ResolvedCallSite = {
                    range: cloneRange(entry.range),
                    expression: entry.expression,
                    edges: entry.edges.map(edge => ({
                        calleeId: internCallee(edge),
                        edgeKind: edge.edgeKind,
                        isVirtualDispatch: edge.isVirtualDispatch
                    }))
                }
                return resolved
            }
            const unresolved: UnresolvedCallSite = {
                range: cloneRange(entry.range),
                expression: entry.expression,
                issueId: internIssue(entry)
            }
            return unresolved
        })

        return { callees, issues, sites }
    }
}
