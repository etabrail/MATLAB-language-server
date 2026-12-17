// Copyright 2026 The MathWorks, Inc.

import { Location, Range } from 'vscode-languageserver'
import {
    RenameEditableOccurrence,
    referenceLocationKey
} from '../indexing/ReferenceOccurrences'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export type RenameEditRole = RenameEditableOccurrence['role'] | 'layout'

export interface RenameEdit {
    readonly location: Location
    readonly role: RenameEditRole
}

export interface RenameEditFileGroup {
    readonly fileKey: string
    readonly uri: string
    readonly edits: readonly RenameEdit[]
}

interface MutableRenameEditFileGroup {
    readonly fileKey: string
    readonly uri: string
    readonly edits: RenameEdit[]
}

/** Unique reference and layout edits for one rename attempt, discarded on retry. */
export class RenameEditSet {
    private readonly byLocation = new Map<string, RenameEdit>()
    private readonly groupsByKey = new Map<string, MutableRenameEditFileGroup>()
    private readonly orderedGroups: MutableRenameEditFileGroup[] = []

    constructor (
        occurrences: readonly RenameEditableOccurrence[],
        layoutLocations: readonly Location[]
    ) {
        for (const occurrence of occurrences) {
            this.add(occurrence.location, occurrence.role)
        }
        for (const location of layoutLocations) {
            this.add(location, 'layout')
        }
    }

    get count (): number {
        return this.byLocation.size
    }

    get fileGroups (): readonly RenameEditFileGroup[] {
        return this.orderedGroups
    }

    getFile (fileKey: string): RenameEditFileGroup | undefined {
        return this.groupsByKey.get(fileKey)
    }

    has (uri: string, range: Range): boolean {
        return this.byLocation.has(referenceLocationKey({ uri, range }))
    }

    private add (location: Location, role: RenameEditRole): void {
        const canonicalLocation = Location.create(toCanonicalFileUri(location.uri), location.range)
        const locationKey = referenceLocationKey(canonicalLocation)
        if (this.byLocation.has(locationKey)) {
            return
        }

        const edit = { location: canonicalLocation, role }
        this.byLocation.set(locationKey, edit)
        const fileKey = canonicalFileKey(canonicalLocation.uri)
        let group = this.groupsByKey.get(fileKey)
        if (group == null) {
            group = { fileKey, uri: canonicalLocation.uri, edits: [] }
            this.groupsByKey.set(fileKey, group)
            this.orderedGroups.push(group)
        }
        group.edits.push(edit)
    }
}
