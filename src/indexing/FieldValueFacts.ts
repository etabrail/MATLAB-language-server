// Copyright 2026 The MathWorks, Inc.

import {
    VersionId,
    VersionSet,
    MAX_LAZY_CALL_DEPTH,
    SubstFrame,
    pushSubstFrame,
    isPathPrefix,
    pathToKey,
    VersionGraph
} from './FieldVersionGraph'

/** Facts learned from callers survive the graph that supplied the arguments. */
export class FieldParameterFacts {
    readonly handles = new Set<string>()
    readonly nonLogical = new Set<string>()
}

/** Each pass tracks the parameter versions inspected by its value predicates. */
export class FieldValueFacts {
    private readonly inspectedHandleParamIds = new Set<VersionId>()
    private readonly inspectedNonLogicalParamIds = new Set<VersionId>()
    private readonly handleCtorIds = new Set<VersionId>()

    constructor (private readonly graph: VersionGraph, private readonly parameters: FieldParameterFacts) {}

    recordHandleConstructor (id: VersionId): void {
        this.handleCtorIds.add(id)
    }

    /** Only new facts about inspected parameters require another pass. */
    updateParameters (): boolean {
        const { handles, nonLogical } = this.parameters
        const initialCount = handles.size + nonLogical.size
        this.collectParameters(this.inspectedHandleParamIds, handles, incoming => this.isHandleVersion(incoming))
        this.collectParameters(this.inspectedNonLogicalParamIds, nonLogical, incoming => this.isNonLogicalControlValue(incoming))
        return handles.size + nonLogical.size > initialCount
    }

    private collectParameters (inspected: Set<VersionId>, known: Set<string>, matches: (incoming: VersionSet) => boolean): void {
        for (const paramId of inspected) {
            const incoming = this.graph.paramIncomingArgs.get(paramId)
            if (incoming == null || incoming.size === 0) continue
            const paramNode = this.graph.nodes.get(paramId)
            if (paramNode?.kind !== 'param') continue
            const paramKey = `${paramNode.scopeKey}#${paramNode.paramIndex}`
            if (!known.has(paramKey) && matches(incoming)) {
                known.add(paramKey)
            }
        }
    }

    isHandleVersion (vs: VersionSet, initialPath: readonly string[] = []): boolean {
        if (vs.size === 0 || (this.handleCtorIds.size === 0 && this.parameters.handles.size === 0)) return false
        const seen = new Set<string>()
        const stack: Array<{ readonly id: VersionId, readonly path: readonly string[] }> = []
        for (const id of vs) stack.push({ id, path: initialPath })
        while (stack.length > 0) {
            const { id, path } = stack.pop() as { readonly id: VersionId, readonly path: readonly string[] }
            if (path.length === 0 && this.handleCtorIds.has(id)) return true
            if (path.length > 12) continue
            const visitKey = `${id}|${pathToKey(path)}`
            if (seen.has(visitKey)) continue
            seen.add(visitKey)
            const node = this.graph.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'copy':
                    for (const f of node.from) stack.push({ id: f, path })
                    break
                case 'project':
                    for (const b of node.base) stack.push({ id: b, path: [...node.prefix, ...path] })
                    break
                case 'write':
                    if (path.length === 0) {
                        for (const p of node.prev) stack.push({ id: p, path })
                        for (const r of node.rhs) stack.push({ id: r, path })
                    } else if (isPathPrefix(node.path, path)) {
                        const rem = path.slice(node.path.length)
                        for (const r of node.rhs) stack.push({ id: r, path: rem })
                    } else {
                        for (const p of node.prev) stack.push({ id: p, path })
                        if (isPathPrefix(path, node.path)) {
                            for (const r of node.rhs) stack.push({ id: r, path: [] })
                        }
                    }
                    break
                case 'kill':
                case 'dynamic_kill':
                    for (const p of node.prev) stack.push({ id: p, path })
                    break
                case 'dynamic_write':
                    for (const p of node.prev) stack.push({ id: p, path })
                    for (const s of node.sourceVersions) stack.push({ id: s, path: [] })
                    break
                case 'struct_literal':
                    if (path.length > 0) {
                        const child = node.fields.get(path[0])
                        if (child != null) {
                            for (const c of child) stack.push({ id: c, path: path.slice(1) })
                        }
                    } else {
                        for (const fv of node.fields.values()) {
                            for (const c of fv) stack.push({ id: c, path: [] })
                        }
                    }
                    break
                case 'merge':
                    for (const d of node.dst) stack.push({ id: d, path })
                    for (const s of node.src) stack.push({ id: s, path })
                    break
                case 'persistent':
                    for (const initId of node.init) stack.push({ id: initId, path })
                    break
                case 'param': {
                    this.inspectedHandleParamIds.add(id)
                    if (path.length === 0 && this.parameters.handles.has(`${node.scopeKey}#${node.paramIndex}`)) {
                        return true
                    }
                    const incoming = this.graph.paramIncomingArgs.get(id)
                    if (incoming != null) {
                        for (const argId of incoming) stack.push({ id: argId, path })
                    }
                    break
                }
                case 'call_return':
                    for (const b of node.body) stack.push({ id: b, path })
                    break
                case 'branch_join':
                    for (const br of node.branches) {
                        for (const b of br) stack.push({ id: b, path })
                    }
                    break
                case 'unknown':
                    if (node.inputVersions.size > 0 && (node.originClass === 'aggregate_element' || node.cell != null)) {
                        for (const inp of node.inputVersions) stack.push({ id: inp, path: [] })
                    }
                    break
                default:
                    break
            }
        }
        return false
    }

    isDefiniteNonScalarStruct (
        vs: VersionSet,
        initialPath: readonly string[] = [],
        followParams = false,
        initialFrame: SubstFrame | null = null
    ): boolean {
        if (vs.size === 0) return false
        const seen = new Set<string>()
        const stack: Array<{ readonly id: VersionId, readonly path: readonly string[], readonly frame: SubstFrame | null }> = []
        for (const id of vs) stack.push({ id, path: initialPath, frame: initialFrame })
        while (stack.length > 0) {
            const top = stack.pop()
            if (top == null) continue
            const { id, path, frame } = top
            const frameKey = frame == null ? '' : frame.chainKey
            const key = `${id}|${frameKey}|${path.length === 0 ? '' : pathToKey(path)}`
            if (seen.has(key)) continue
            seen.add(key)
            const defRes = this.graph.resolveParamDefaultInFrame(id, frame)
            if (defRes != null) {
                for (const dId of defRes.versions) stack.push({ id: dId, path, frame: defRes.nextFrame })
                continue
            }
            const node = this.graph.nodes.get(id)
            if (path.length === 0) {
                const taints = this.graph.nodeTaints.get(id)
                if (taints?.some(t => t.kind === 'non_scalar_indexing' && !this.graph.shouldSuppressNodeTaint(node, t, frame)) === true) return true
            }
            if (node == null) continue
            switch (node.kind) {
                case 'struct_literal':
                    if (path.length === 0) {
                        if (node.shape === 'non_scalar' || (node.shape === 'unknown_cell' && !this.graph.isResolvedScalarStructLiteral(node, frame))) {
                            return true
                        }
                    } else {
                        const fieldVs = node.fields.get(path[0])
                        if (fieldVs != null) {
                            for (const fId of fieldVs) stack.push({ id: fId, path: path.slice(1), frame })
                        }
                    }
                    break
                case 'project':
                    for (const bId of node.base) stack.push({ id: bId, path: [...node.prefix, ...path], frame })
                    break
                case 'copy':
                    if (path.length === 0 && node.nonScalarReplica === true) return true
                    for (const fId of node.from) stack.push({ id: fId, path, frame })
                    break
                case 'write':
                    if (path.length === 0 && node.nonScalarReplica === true) return true
                    if (path.length > 0 && node.path.length > 0 && node.path.length <= path.length &&
                        node.path.every((seg, idx) => seg === path[idx])) {
                        const rest = path.slice(node.path.length)
                        for (const rId of node.rhs) stack.push({ id: rId, path: rest, frame })
                        if (node.occurrence.conditional) {
                            for (const pId of node.prev) stack.push({ id: pId, path, frame })
                        }
                    } else {
                        for (const pId of node.prev) stack.push({ id: pId, path, frame })
                    }
                    break
                case 'call_return':
                    if (node.lazyBinding != null) {
                        if ((frame?.depth ?? 0) >= MAX_LAZY_CALL_DEPTH) return true
                        const nextFrame = pushSubstFrame(frame, node.lazyBinding)
                        for (const bId of node.body) stack.push({ id: bId, path, frame: nextFrame })
                    } else {
                        for (const bId of node.body) stack.push({ id: bId, path, frame })
                    }
                    break
                case 'branch_join':
                    if (path.length === 0 && node.unmodeledAlternative === true) return true
                    for (const br of node.branches) {
                        for (const bId of br) stack.push({ id: bId, path, frame })
                    }
                    break
                case 'merge':
                    for (const dId of node.dst) stack.push({ id: dId, path, frame })
                    for (const sId of node.src) stack.push({ id: sId, path, frame })
                    break
                case 'persistent':
                    for (const iId of node.init) stack.push({ id: iId, path, frame })
                    break
                case 'param': {
                    const pRes = this.graph.resolveParamInFrame(node, frame)
                    if (pRes.kind === 'supplied') {
                        for (const argId of pRes.versions) stack.push({ id: argId, path, frame: pRes.nextFrame })
                    } else if (pRes.kind === 'unmatched' && followParams) {
                        if (this.graph.isParamOpen(node)) return true
                        const incoming = this.graph.paramIncomingArgs.get(id)
                        if (incoming != null) {
                            for (const argId of incoming) stack.push({ id: argId, path, frame: null })
                        }
                    }
                    break
                }
                case 'unknown':
                    if (
                        node.originClass === 'aggregate_element' ||
                        node.cell != null ||
                        ((node.originClass === 'independent_external_api' || node.originClass === 'dependent_external_api') &&
                            /\b(?:dir|ver|whos|dbstack|regexp|regexpi)\b/.test(node.reason))
                    ) {
                        return true
                    }
                    break
                default:
                    break
            }
        }
        return false
    }

    isNonLogicalControlValue (vs: VersionSet): boolean {
        if (vs.size === 0) return false
        const seen = new Set<VersionId>()
        const stack = [...vs]
        while (stack.length > 0) {
            const id = stack.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.graph.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'struct_literal':
                case 'write':
                case 'kill':
                case 'dynamic_write':
                case 'dynamic_kill':
                case 'merge':
                case 'persistent':
                    return true
                case 'unknown':
                    if (
                        node.cell != null ||
                        node.originClass === 'aggregate_element' ||
                        node.originClass === 'opaque_expr' ||
                        ((node.originClass === 'independent_external_api' || node.originClass === 'dependent_external_api') &&
                            node.nonCell !== true)
                    ) {
                        return true
                    }
                    break
                case 'copy':
                    stack.push(...node.from)
                    break
                case 'call_return':
                    stack.push(...node.body)
                    break
                case 'branch_join':
                    for (const br of node.branches) stack.push(...br)
                    break
                case 'param': {
                    this.inspectedNonLogicalParamIds.add(id)
                    if (this.graph.isParamOpen(node) || this.parameters.nonLogical.has(`${node.scopeKey}#${node.paramIndex}`)) {
                        return true
                    }
                    const incoming = this.graph.paramIncomingArgs.get(id)
                    if (incoming != null) {
                        stack.push(...incoming)
                    }
                    break
                }
                default:
                    break
            }
        }
        return false
    }

    hasSynthesizedStaticFields (vs: VersionSet): boolean {
        if (vs.size === 0) return false
        const seen = new Set<VersionId>()
        const stack = [...vs]
        while (stack.length > 0) {
            const id = stack.pop() as VersionId
            if (seen.has(id)) continue
            seen.add(id)
            const node = this.graph.nodes.get(id)
            if (node == null) continue
            switch (node.kind) {
                case 'struct_literal':
                    if (node.fields.size > 0) return true
                    break
                case 'write':
                    return true
                case 'copy':
                    stack.push(...node.from)
                    break
                case 'branch_join':
                    for (const br of node.branches) stack.push(...br)
                    break
                case 'call_return':
                    stack.push(...node.body)
                    break
                case 'merge':
                    stack.push(...node.dst, ...node.src)
                    break
                case 'dynamic_write':
                    stack.push(...node.prev, ...node.sourceVersions)
                    break
                case 'kill':
                case 'dynamic_kill':
                    stack.push(...node.prev)
                    break
                case 'unknown':
                    if (node.originClass === 'aggregate_element' || node.cell != null) {
                        stack.push(...node.inputVersions)
                    }
                    break
                default:
                    break
            }
        }
        return false
    }
}
