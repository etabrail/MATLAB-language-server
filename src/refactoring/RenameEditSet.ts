// Copyright 2026 The MathWorks, Inc.

import { Location } from 'vscode-languageserver'
import {
    KeyedReference,
    keyReference,
    RenameEditableOccurrence
} from '../indexing/ReferenceOccurrences'

export type RenameEditRole = RenameEditableOccurrence['role'] | 'layout'

export interface RenameEdit extends KeyedReference {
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
            this.add(occurrence, occurrence.role)
        }
        for (const location of layoutLocations) {
            this.add(keyReference(location), 'layout')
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

    has (referenceKey: string): boolean {
        return this.byLocation.has(referenceKey)
    }

    private add (reference: KeyedReference, role: RenameEditRole): void {
        if (this.byLocation.has(reference.key)) {
            return
        }

        const edit = { ...reference, role }
        this.byLocation.set(reference.key, edit)
        let group = this.groupsByKey.get(reference.fileKey)
        if (group == null) {
            group = { fileKey: reference.fileKey, uri: reference.location.uri, edits: [] }
            this.groupsByKey.set(reference.fileKey, group)
            this.orderedGroups.push(group)
        }
        group.edits.push(edit)
    }
}
