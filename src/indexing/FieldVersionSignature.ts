// Copyright 2026 The MathWorks, Inc.

import type { VersionId, VersionSet, ValueVersionNode, VersionGraph } from './FieldVersionGraph'

export function collectFlattenedBranchJoinIds (
    g: VersionGraph,
    joinNode: Extract<ValueVersionNode, { kind: 'branch_join' }>,
    outIds: Set<VersionId>,
    seenJoins: Set<VersionId> = new Set()
): boolean {
    let hasAbsent = false
    const stack: Array<Extract<ValueVersionNode, { kind: 'branch_join' }>> = [joinNode]
    seenJoins.add(joinNode.id)
    while (stack.length > 0) {
        const cur = stack.pop() as Extract<ValueVersionNode, { kind: 'branch_join' }>
        if (cur.hasAbsentBranch === true) {
            hasAbsent = true
        }
        for (const br of cur.branches) {
            if (br.size === 0) {
                hasAbsent = true
                continue
            }
            for (const bid of br) {
                const bNode = g.nodes.get(bid)
                if (bNode?.kind === 'branch_join') {
                    if (!seenJoins.has(bid)) {
                        seenJoins.add(bid)
                        stack.push(bNode)
                    }
                } else {
                    outIds.add(bid)
                }
            }
        }
    }
    return hasAbsent
}

export function describeVersionSetSig (g: VersionGraph, vs: VersionSet, depth = 0, memo: Map<string, string> = new Map()): string {
    if (vs.size === 0 || depth > 3) {
        return ''
    }
    const parts: string[] = []
    for (const id of vs) {
        const mKey = `${id}|${depth}`
        const cached = memo.get(mKey)
        if (cached != null) {
            if (cached.length > 0) {
                parts.push(cached)
            }
            continue
        }
        const n = g.nodes.get(id)
        if (n == null) {
            continue
        }
        memo.set(mKey, '')
        let sig = ''
        switch (n.kind) {
            case 'struct_literal':
                sig = `sl:${n.label}:${Array.from(n.fields.keys()).sort().join(',')}`
                break
            case 'param':
                sig = `p:${n.scopeKey}:${n.paramIndex}`
                break
            case 'write':
                sig = `w:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                break
            case 'kill':
                sig = `k:${n.path.join('.')}(${describeVersionSetSig(g, n.prev, depth + 1, memo)})`
                break
            case 'copy':
                sig = `c(${describeVersionSetSig(g, n.from, depth + 1, memo)})`
                break
            case 'project':
                sig = `pr:${n.prefix.join('.')}(${describeVersionSetSig(g, n.base, depth + 1, memo)})`
                break
            case 'call_return':
                if (n.lazyBinding != null) {
                    const argSigs = n.lazyBinding.callerArgs.map(a => describeVersionSetSig(g, a, depth + 1, memo)).join(',')
                    const omittedSig = n.lazyBinding.omittedArgIndices != null
                        ? [...n.lazyBinding.omittedArgIndices].sort((a, b) => a - b).join(',')
                        : ''
                    sig = `r:${n.calleeScopeKey}:${n.outputIndex}:L(${argSigs}|${omittedSig})`
                } else {
                    sig = `r:${n.calleeScopeKey}:${n.outputIndex}(${describeVersionSetSig(g, n.body, depth + 1, memo)})`
                }
                break
            case 'persistent':
                sig = `ps:${n.varName}:${n.mode}(${describeVersionSetSig(g, n.init, depth + 1, memo)})`
                break
            case 'branch_join': {
                const flatIds = new Set<VersionId>()
                const flatHasAbsent = collectFlattenedBranchJoinIds(g, n, flatIds)
                const flatSigs = Array.from(flatIds).map(fid => describeVersionSetSig(g, new Set([fid]), depth + 1, memo))
                sig = `bj${flatHasAbsent ? ':abs' : ''}[${Array.from(new Set(flatSigs)).sort().join('|')}]`
                break
            }
            case 'merge':
                sig = `mg:${n.mode}(${describeVersionSetSig(g, n.dst, depth + 1, memo)}|${describeVersionSetSig(g, n.src, depth + 1, memo)})`
                break
            case 'dynamic_write':
                sig = `dw:${n.keyExpr}`
                break
            case 'dynamic_kill':
                sig = `dk:${n.keyExpr}`
                break
            case 'dynamic_project':
                sig = `dp:${n.keyExpr}`
                break
            case 'unknown':
                sig = `u:${n.originClass}`
                break
        }
        memo.set(mKey, sig)
        if (sig.length > 0) {
            parts.push(sig)
        }
    }
    return Array.from(new Set(parts)).sort().join(';')
}
