// Copyright 2026 The MathWorks, Inc.

import { isDeepStrictEqual } from 'node:util'
import type { ReferencesResult } from './MatlabNavigationProtocol'
import type { ReferenceRunFile } from './ReferenceRuns'

interface Base {
    cursor: number
    files: readonly ReferenceRunFile[]
    inputs: string[]
}

export type ReferenceReply = ReferencesResult<ReferenceRunFile> & {
    readLease?: { inputs?: string[] }
    referenceDelta?: { cursor: number, base?: number, order?: number[], inputsUnchanged?: true }
}

/** Entity IDs are local to a response. Compare owners by position within their file. */
function equivalent (before: ReferenceRunFile, after: ReferenceRunFile): boolean {
    if (!isDeepStrictEqual(before.revision, after.revision) || before.entities.length !== after.entities.length ||
        before.runs.length !== after.runs.length) return false
    const ids = new Map<string, string>()
    for (let i = 0; i < before.entities.length; i++) {
        const entity = before.entities[i]
        const current = after.entities[i]
        if (!isDeepStrictEqual({ ...entity, id: current.id }, current)) return false
        ids.set(entity.id, current.id)
    }
    return before.runs.every((run, i) => {
        const next = after.runs[i]
        return 'ownerId' in run && 'ownerId' in next && ids.get(run.ownerId) === next.ownerId &&
            run.role === next.role && run.spans.length === next.spans.length && run.spans.every((n, j) => n === next.spans[j])
    })
}

/** Keep fresh IDs disjoint from the IDs of all previously transmitted groups. */
function withPrefix (file: ReferenceRunFile, prefix: string): ReferenceRunFile {
    return {
        revision: file.revision,
        entities: file.entities.map(entity => ({ ...entity, id: prefix + entity.id })),
        runs: file.runs.map(run => 'ownerId' in run ? { ...run, ownerId: prefix + run.ownerId } : run)
    }
}

/** One complete comparison base per connection. Every query still runs the live analysis. */
export default class ReferenceDeltas {
    private previous?: Base
    private serial = 0

    reset (): void {
        this.previous = undefined
    }

    encode (result: ReferenceReply, cursor: number): ReferenceReply {
        const inputs = result.readLease?.inputs
        if (inputs == null || result.outcome !== 'analyzed' || result.symbolScope !== 'workspace' ||
            result.limitations.length !== 0 || result.failedFiles.length !== 0 || result.skippedFiles.length !== 0 ||
            result.unresolvedCandidates.length !== 0 || result.files.length > 512) return result
        let spans = 0
        for (const file of result.files) {
            if (file.revision.lifecycleState !== 'closed') return result
            for (const run of file.runs) {
                spans += run.spans.length
                if ('ownerIssue' in run || spans > 2048 * 4) return result
            }
        }
        const previous = this.previous
        const next = ++this.serial
        this.previous = { cursor: next, files: result.files, inputs }
        if (previous?.cursor !== cursor) return { ...result, referenceDelta: { cursor: next } }

        const positions = new Map(previous.files.map((file, index) => [file.revision.uri, index]))
        const order: number[] = []
        const files: ReferenceRunFile[] = []
        const prefix = 'd' + String(next) + ':'
        for (const file of result.files) {
            const index = positions.get(file.revision.uri)
            if (index != null && !file.entities.some(e => e.id === result.targetEntityId) && equivalent(previous.files[index], file)) {
                order.push(index)
            } else {
                order.push(-1)
                files.push(file)
            }
        }
        const same = inputs === previous.inputs || (inputs.length === previous.inputs.length && inputs.every((n, i) => n === previous.inputs[i]))
        const reused = files.length !== result.files.length
        return {
            ...result,
            targetEntityId: reused ? prefix + result.targetEntityId : result.targetEntityId,
            files: reused ? files.map(file => withPrefix(file, prefix)) : result.files,
            readLease: same ? { ...result.readLease, inputs: undefined } : result.readLease,
            referenceDelta: { cursor: next, base: cursor, order, inputsUnchanged: same ? true : undefined }
        }
    }
}
