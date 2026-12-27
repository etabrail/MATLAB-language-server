// Copyright 2026 The MathWorks, Inc.

import type { Position, Range } from 'vscode-languageserver'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    VersionId,
    VersionSet,
    RecordedCursorSite,
    RecordedStructCursorSite,
    pathToKey,
    RecordedFieldCursor
} from './FieldVersionGraph'

const MAX_CACHED_WORKSPACE_CURSORS = 200_000

interface FieldCursorSelection {
    readonly kind: 'usage' | 'shape'
    readonly targetKey: string
    readonly position: Position
}

export type FieldCursorRequest = FieldCursorSelection | { readonly kind: 'all' }

/** Merge repeated cursor versions in a workspace cache. Keep every visit for a targeted query. */
export class CursorCollector {
    private readonly list: RecordedFieldCursor[] = []
    private readonly usageByKey = new Map<string, { readonly site: RecordedCursorSite, readonly versions: Set<VersionId> }>()
    private readonly shapeByKey = new Map<string, { readonly site: RecordedStructCursorSite, readonly versions: Set<VersionId> }>()
    private readonly paramKeysByScopeAndVar = new Map<string, Set<string>>()
    private _truncated = false

    constructor (private readonly request: FieldCursorRequest) {}

    includesFile (key: string): boolean {
        return this.request.kind === 'all' || this.request.targetKey === key
    }

    accepts (kind: FieldCursorSelection['kind'], range: Range): boolean {
        if (this.request.kind === 'all') return !this.truncated
        return this.request.kind === kind && isPositionWithinRange(this.request.position, range)
    }

    get truncated (): boolean {
        return this._truncated
    }

    push (item: RecordedFieldCursor): void {
        if (this.request.kind !== 'all') {
            this.list.push(item)
            return
        }
        if ('path' in item) {
            const r = item.range
            const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.basePath ?? [])}\0${pathToKey(item.path)}\0${item.unsupportedReason ?? ''}`
            const existing = this.usageByKey.get(key)
            if (existing != null) {
                for (const v of item.versions) existing.versions.add(v)
                return
            }
            if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
                this._truncated = true
                return
            }
            const versions = new Set(item.versions)
            this.usageByKey.set(key, { site: { ...item, versions }, versions })
            return
        }
        const r = item.range
        const key = `${item.scopeKey}\0${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}\0${item.cursorKind}\0${item.rootVarName}\0${pathToKey(item.prefixPath)}\0${item.unsupportedReason ?? ''}`
        const effVersions = item.guardedValues ?? item.versions
        const existing = this.shapeByKey.get(key)
        if (existing != null) {
            for (const v of effVersions) existing.versions.add(v)
            return
        }
        if (this.usageByKey.size + this.shapeByKey.size >= MAX_CACHED_WORKSPACE_CURSORS) {
            this._truncated = true
            return
        }
        const versions = new Set(effVersions)
        const site: RecordedStructCursorSite = {
            range: item.range,
            rootVarName: item.rootVarName,
            prefixPath: item.prefixPath,
            enclosingScope: item.enclosingScope,
            scopeKey: item.scopeKey,
            cursorKind: item.cursorKind,
            versions,
            ...(item.unsupportedReason != null ? { unsupportedReason: item.unsupportedReason } : {})
        }
        this.shapeByKey.set(key, { site, versions })
        if (item.cursorKind === 'param') {
            const mapKey = `${item.scopeKey}\0${item.rootVarName}`
            let keys = this.paramKeysByScopeAndVar.get(mapKey)
            if (keys == null) {
                keys = new Set<string>()
                this.paramKeysByScopeAndVar.set(mapKey, keys)
            }
            keys.add(key)
        }
    }

    rebindParam (scopeKey: string, rootVarName: string, versions: VersionSet): void {
        if (this.request.kind !== 'all') {
            for (let ci = 0; ci < this.list.length; ci++) {
                const c = this.list[ci]
                if (c.cursorKind === 'param' && c.rootVarName === rootVarName && c.scopeKey === scopeKey) {
                    this.list[ci] = { ...c, versions }
                }
            }
            return
        }
        const keys = this.paramKeysByScopeAndVar.get(`${scopeKey}\0${rootVarName}`)
        if (keys == null) return
        for (const key of keys) {
            const existing = this.shapeByKey.get(key)
            if (existing != null) {
                const nextVersions = new Set(versions)
                this.shapeByKey.set(key, { site: { ...existing.site, versions: nextVersions }, versions: nextVersions })
            }
        }
    }

    toArray (): RecordedFieldCursor[] {
        if (this.request.kind !== 'all') {
            return this.list
        }
        const out: RecordedFieldCursor[] = []
        for (const entry of this.usageByKey.values()) out.push(entry.site)
        for (const entry of this.shapeByKey.values()) out.push(entry.site)
        return out
    }
}

export type FieldCursorIndex = ReadonlyMap<string, {
    readonly usage: readonly RecordedCursorSite[]
    readonly shape: readonly RecordedStructCursorSite[]
}>

export function indexFieldCursors (cursors: readonly RecordedFieldCursor[]): FieldCursorIndex {
    const cursorsByFileKey = new Map<string, { usage: RecordedCursorSite[], shape: RecordedStructCursorSite[] }>()
    for (const c of cursors) {
        const sepIdx = c.scopeKey.lastIndexOf('::')
        const fileKey = sepIdx >= 0 ? c.scopeKey.slice(0, sepIdx) : c.scopeKey
        let bucket = cursorsByFileKey.get(fileKey)
        if (bucket == null) {
            bucket = { usage: [], shape: [] }
            cursorsByFileKey.set(fileKey, bucket)
        }
        if ('path' in c) {
            bucket.usage.push(c)
        } else {
            bucket.shape.push(c)
        }
    }
    return cursorsByFileKey
}

export function matchingFieldCursors (
    index: FieldCursorIndex,
    request: FieldCursorSelection
): RecordedFieldCursor[] {
    const sites: readonly RecordedFieldCursor[] = index.get(request.targetKey)?.[request.kind] ?? []
    return sites.filter(site => isPositionWithinRange(request.position, site.range))
}
