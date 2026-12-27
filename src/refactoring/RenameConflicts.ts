// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import { referenceLocationKey } from '../indexing/ReferenceOccurrences'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import type {
    RenameSiteConflictCause,
    RenameDestinationConflictCause,
    RenameResourceConflictCause,
    RenameResourceConflictInfo,
    RenameBindingKind,
    ExpectedAbsentRenamePath,
    RenameCollisionInfo,
    RenameValidationOutcome
} from './RenameValidation'

/**
 * Groups destination and sibling filesystem conflicts by canonical path across one validation
 * attempt. Keeps move order, places an occupied destination first within its move, and orders
 * remaining sibling matches by canonical UTF-16 key. Internal messages keep the first diagnostic.
 */
export interface ResourceConflictFinding {
    readonly uri: string
    readonly cause: RenameResourceConflictCause
    readonly message: string
}

interface MutableResourceConflict {
    uri: string
    hasDestination: boolean
    hasShadowing: boolean
    message: string
}

class ResourceConflictCollector {
    private readonly order: string[] = []
    private readonly byKey = new Map<string, MutableResourceConflict>()
    private firstMessage: string | null = null

    getFirstMessage (): string | null {
        return this.firstMessage
    }

    recordMove (dest: ResourceConflictFinding | null, siblings: readonly ResourceConflictFinding[]): void {
        if (this.firstMessage == null) {
            this.firstMessage = dest?.message ?? siblings[0]?.message ?? null
        }
        const sortedSiblings = [...siblings].sort((a, b) => {
            const ka = canonicalFileKey(a.uri)
            const kb = canonicalFileKey(b.uri)
            return ka < kb ? -1 : ka > kb ? 1 : 0
        })
        const moveEntries: MutableResourceConflict[] = []
        const byMoveKey = new Map<string, MutableResourceConflict>()
        for (const finding of dest != null ? [dest, ...sortedSiblings] : sortedSiblings) {
            const key = canonicalFileKey(finding.uri)
            const isShadowing = finding.cause === 'filesystem_shadowing'
            let entry = byMoveKey.get(key)
            if (entry == null) {
                entry = {
                    uri: finding.uri,
                    hasDestination: !isShadowing,
                    hasShadowing: isShadowing,
                    message: finding.message
                }
                byMoveKey.set(key, entry)
                moveEntries.push(entry)
            } else {
                // Prefer the directory-entry spelling when destination and sibling checks match.
                if (isShadowing) {
                    entry.uri = finding.uri
                }
                entry.hasDestination = entry.hasDestination || !isShadowing
                entry.hasShadowing = entry.hasShadowing || isShadowing
            }
        }
        for (const entry of moveEntries) {
            const key = canonicalFileKey(entry.uri)
            const existing = this.byKey.get(key)
            if (existing == null) {
                this.byKey.set(key, { ...entry })
                this.order.push(key)
                continue
            }
            if (entry.hasShadowing) {
                existing.uri = entry.uri
            }
            existing.hasDestination = existing.hasDestination || entry.hasDestination
            existing.hasShadowing = existing.hasShadowing || entry.hasShadowing
        }
    }

    drain (): RenameResourceConflictInfo[] {
        const drained: RenameResourceConflictInfo[] = []
        for (const key of this.order) {
            const entry = this.byKey.get(key)
            if (entry != null) {
                const causes: RenameResourceConflictCause[] = []
                if (entry.hasDestination) {
                    causes.push('destination_exists')
                }
                if (entry.hasShadowing) {
                    causes.push('filesystem_shadowing')
                }
                drained.push({ kind: 'resource_conflict', uri: entry.uri, causes, message: entry.message })
            }
        }
        return drained
    }
}

/** Keep the first finding per binding or site and group file conflicts in move order. */
export class RenameConflicts {
    private readonly collisions: RenameCollisionInfo[] = []
    private readonly seenBindings = new Set<string>()
    private readonly seenSites = new Set<string>()
    private readonly seenDestinations = new Set<string>()
    private readonly resources = new ResourceConflictCollector()

    get hasSymbolConflicts (): boolean {
        return this.collisions.length > 0
    }

    binding (
        bindingKind: RenameBindingKind,
        uri: string,
        range: Range,
        message: string
    ): void {
        const bindingKey = referenceLocationKey({ uri, range })
        if (this.seenBindings.has(bindingKey)) {
            return
        }
        this.seenBindings.add(bindingKey)
        this.collisions.push({
            kind: 'binding_conflict',
            bindingKind,
            uri,
            range,
            message
        })
    }

    site (
        cause: RenameSiteConflictCause,
        uri: string,
        range: Range,
        message: string,
        relatedUri?: string
    ): void {
        // One winning cause per physical caller/reference range per attempt.
        const siteKey = referenceLocationKey({ uri, range })
        if (this.seenSites.has(siteKey)) {
            return
        }
        this.seenSites.add(siteKey)
        this.collisions.push({
            kind: 'site_conflict',
            uri,
            range,
            cause,
            ...(relatedUri != null ? { relatedUri } : {}),
            message
        })
    }

    destination (
        cause: RenameDestinationConflictCause,
        uri: string,
        message: string,
        relatedUri?: string
    ): void {
        // Repeated lookup contexts reporting the same destination identity count once;
        // distinct related paths and distinct causes remain distinct findings.
        const destKey = `${cause}|${canonicalFileKey(uri)}|${relatedUri != null ? canonicalFileKey(relatedUri) : ''}`
        if (this.seenDestinations.has(destKey)) {
            return
        }
        this.seenDestinations.add(destKey)
        this.collisions.push({
            kind: 'destination_conflict',
            uri,
            cause,
            ...(relatedUri != null ? { relatedUri } : {}),
            message
        })
    }

    recordMove (destination: ResourceConflictFinding | null, siblings: readonly ResourceConflictFinding[]): void {
        this.resources.recordMove(destination, siblings)
    }

    result (expectedAbsentPath?: ExpectedAbsentRenamePath): RenameValidationOutcome {
        const resources = this.resources.drain()
        if (this.hasSymbolConflicts || resources.length > 0) {
            return {
                ok: false,
                status: 'rejected',
                reason: this.collisions[0]?.message ?? this.resources.getFirstMessage() ?? resources[0].message,
                collisions: [...this.collisions, ...resources]
            }
        }
        return expectedAbsentPath == null ? { ok: true } : { ok: true, expectedAbsentPath }
    }
}
