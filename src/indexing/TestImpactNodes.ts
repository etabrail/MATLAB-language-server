// Copyright 2026 The MathWorks, Inc.

import { SymbolKind } from 'vscode-languageserver'
import { buildEntityFromFlattenedNode, comparePositions } from './MatlabDefinitionResolver'
import { NavigationReadTracker } from './MatlabNavigationSession'
import { NavigationEntitySpec } from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

export interface ImpactNode {
    readonly key: string
    readonly uri: string
    readonly entity: NavigationEntitySpec
}

export function compareStrings (a: string, b: string): number {
    return a < b ? -1 : (a > b ? 1 : 0)
}

function makeNodeKey (entity: NavigationEntitySpec): string {
    const fileKey = canonicalFileKey(entity.uri)
    const sel = entity.selectionRange
    return `${entity.entityKind}|${fileKey}|${entity.symbolKind}|${entity.namePath}|${sel.start.line}:${sel.start.character}-${sel.end.line}:${sel.end.character}`
}

export function makeImpactNode (entity: NavigationEntitySpec): ImpactNode {
    const uri = toCanonicalFileUri(entity.uri)
    return {
        key: makeNodeKey(entity),
        uri,
        entity
    }
}

export function compareImpactNodes (a: ImpactNode, b: ImpactNode): number {
    if (a.uri !== b.uri) return compareStrings(a.uri, b.uri)
    const posCmp = comparePositions(a.entity.selectionRange.start, b.entity.selectionRange.start)
    if (posCmp !== 0) return posCmp
    if (a.entity.namePath !== b.entity.namePath) return compareStrings(a.entity.namePath, b.entity.namePath)
    return a.entity.symbolKind - b.entity.symbolKind
}

export function materializeClassNode (
    classDefUri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(classDefUri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    const cls = physical.symbols.find(flat => flat.leaf.symbol.kind === SymbolKind.Class)
    if (cls == null) {
        return null
    }
    return makeImpactNode(buildEntityFromFlattenedNode(canonicalUri, cls))
}

export function materializeFileNode (
    uri: string,
    tracker: NavigationReadTracker
): ImpactNode | null {
    const canonicalUri = toCanonicalFileUri(uri)
    const physical = tracker.getPhysicalFile(canonicalUri)
    if (physical == null) {
        return null
    }
    return makeImpactNode(physical.fileEntity)
}
