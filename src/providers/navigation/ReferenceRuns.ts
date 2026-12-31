// Copyright 2026 The MathWorks, Inc.

import type { NavigationFile, ReferenceFile, ReferenceOwnerIssue, ReferenceSite, ReferencesResult } from './MatlabNavigationProtocol'

type ReferenceRun = {
    readonly role: ReferenceSite['role']
    readonly spans: number[]
} & ({ readonly ownerId: string } | { readonly ownerIssue: ReferenceOwnerIssue })

export interface ReferenceRunFile extends NavigationFile {
    readonly runs: ReferenceRun[]
}

/** Encode only the file groups of a negotiated referencesWithStatus response. */
export function encodeReferencesResult (
    result: ReferencesResult,
    referenceRuns: boolean
): ReferencesResult | ReferencesResult<ReferenceRunFile> {
    if (!referenceRuns || !('targetEntityId' in result)) return result
    return { ...result, files: result.files.map(encodeReferenceRuns) }
}

/** Preserve site order and start a new run at each change of role or physical owner. */
export function encodeReferenceRuns ({ revision, entities, sites }: ReferenceFile): ReferenceRunFile {
    const runs: ReferenceRun[] = []
    let run: ReferenceRun | undefined
    for (const site of sites) {
        if (run == null || run.role !== site.role || ('ownerId' in site
            ? !('ownerId' in run) || run.ownerId !== site.ownerId
            : !('ownerIssue' in run) || run.ownerIssue !== site.ownerIssue)) {
            run = 'ownerId' in site
                ? { role: site.role, ownerId: site.ownerId, spans: [] }
                : { role: site.role, ownerIssue: site.ownerIssue, spans: [] }
            runs.push(run)
        }
        const { start, end } = site.span
        run.spans.push(start.line, start.character, end.line, end.character)
    }
    return { revision, entities, runs }
}
