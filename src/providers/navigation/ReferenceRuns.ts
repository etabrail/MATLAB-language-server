// Copyright 2026 The MathWorks, Inc.

import type { ReferenceFormat } from '../../lifecycle/MatlabAnalysisProtocol'
import type { NavigationDeclarationRole, NavigationEntity, ReferenceFile, ReferenceOwnerIssue, ReferenceSite, ReferencesResult } from './MatlabNavigationProtocol'

type ReferenceRun = {
    readonly role: ReferenceSite['role']
    readonly spans: number[]
} & ({ readonly ownerId: string } | { readonly ownerIssue: ReferenceOwnerIssue })

type ReferenceEntityRow = readonly [
    id: string, kind: NavigationEntity['entityKind'], name: string, namePath: string, containerName: string, symbolKind: number,
    qualifiedName: string | null, overloadIndex: number | null, declarationRole: NavigationDeclarationRole | null,
    startLine: number, startCharacter: number, endLine: number, endCharacter: number,
    selectionStartLine: number, selectionStartCharacter: number, selectionEndLine: number, selectionEndCharacter: number
]

function entityRow (entity: NavigationEntity): ReferenceEntityRow {
    const { range, selectionRange } = entity
    return [
        entity.id, entity.entityKind, entity.name, entity.namePath, entity.containerName, entity.symbolKind,
        'qualifiedName' in entity ? entity.qualifiedName ?? null : null,
        'overloadIndex' in entity ? entity.overloadIndex ?? null : null,
        'declarationRole' in entity ? entity.declarationRole ?? null : null,
        range.start.line, range.start.character, range.end.line, range.end.character,
        selectionRange.start.line, selectionRange.start.character, selectionRange.end.line, selectionRange.end.character
    ]
}

interface ReferenceRunFile {
    readonly revision: ReferenceFile['revision']
    readonly entities: readonly NavigationEntity[] | readonly ReferenceEntityRow[]
    readonly runs: ReferenceRun[]
}

type EncodedReferences = ReferencesResult | (Omit<ReferencesResult, 'files'> & { files: ReferenceRunFile[] })

export function encodeReferences (result: ReferencesResult, format: ReferenceFormat): EncodedReferences {
    if (format === 'sites') return result
    return { ...result, files: result.files.map(file => encodeReferenceRuns(file, format)) }
}

/** Preserve site order and start a new run at each change of role or physical owner. */
export function encodeReferenceRuns (
    { revision, entities, sites }: ReferenceFile,
    format: 'runs' | 'rows' = 'runs'
): ReferenceRunFile {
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
    return { revision, entities: format === 'rows' ? entities.map(entityRow) : entities, runs }
}
