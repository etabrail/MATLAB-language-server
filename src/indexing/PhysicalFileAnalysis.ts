// Copyright 2026 The MathWorks, Inc.

import { SymbolKind } from 'vscode-languageserver'
import type { MatlabClassInfo, MatlabCodeInfo } from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    buildPhysicalFileSymbolTree,
    computeContainerNameFromChain,
    computeQualifiedSegmentsFromChain,
    formatNamePathSegments,
    formatQualifiedSegments,
    nodeToSegment,
    parseMatlabPathContext,
    PhysicalSymbolNode,
    StructuredQualifiedSegments,
    SymbolPathSegment
} from './MatlabSymbolTree'
import type { FileNavigationEntity, NavigationDeclarationRole } from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

/** Physical declarations and UTF-16 offsets for one pinned parse in a navigation attempt. */
export default class PhysicalFileAnalysis {
    private index?: SourceIndex
    private nodes?: readonly FlattenedPhysicalNode[]
    private entity?: Omit<FileNavigationEntity, 'id'>

    constructor (
        readonly codeInfo: MatlabCodeInfo,
        private readonly text: string
    ) {}

    get sourceIndex (): SourceIndex {
        this.index ??= new SourceIndex(this.text)
        return this.index
    }

    get fileEntity (): Omit<FileNavigationEntity, 'id'> {
        if (this.entity == null) {
            const uri = toCanonicalFileUri(this.codeInfo.uri)
            const { fileStem, isPrivate, packageParts } = parseMatlabPathContext(uri)
            const containerName = isPrivate ? 'private' : packageParts.join('.')
            // MATLAB excludes only the empty line introduced by the last newline.
            const end = this.text.endsWith('\n') ? this.text.length - 1 : this.text.length
            const range = this.sourceIndex.rangeFromOffsets(0, end)
            this.entity = {
                entityKind: 'file',
                uri,
                name: fileStem,
                namePath: fileStem,
                containerName,
                symbolKind: SymbolKind.File,
                range,
                selectionRange: range,
                ...(!isPrivate && packageParts.length > 0 ? { qualifiedName: `${containerName}.${fileStem}` } : {})
            }
        }
        return this.entity
    }

    get symbols (): readonly FlattenedPhysicalNode[] {
        if (this.nodes == null) {
            const classdef = this.codeInfo.globalScopeInfo.classScope?.classdefInfo
            const source = classdef != null && classdef.eventsBlocks.length > 0 ? this.sourceIndex : null
            this.nodes = flattenPhysicalSymbolTree(this.codeInfo, buildPhysicalFileSymbolTree(this.codeInfo, source))
        }
        return this.nodes
    }
}

export interface FlattenedPhysicalNode {
    readonly structuredQualifiedSegments?: StructuredQualifiedSegments
    readonly isPrivateFolder: boolean
    readonly leaf: PhysicalSymbolNode
    readonly namePathSegments: readonly SymbolPathSegment[]
    readonly namePath: string
    readonly qualifiedName?: string
    readonly containerName: string
    readonly declarationRole: NavigationDeclarationRole
    readonly linkedMethodKey?: string
}

function computeDeclarationRoleForNode (
    node: PhysicalSymbolNode,
    codeInfo: MatlabCodeInfo,
    isExternalClassMethodFile: boolean
): { role: NavigationDeclarationRole, linkedMethodKey?: string } {
    if (node.isPrototype) {
        const classdef = codeInfo.globalScopeInfo.classScope?.classdefInfo
        const classKey = classdef != null ? canonicalFileKey(classdef.parentScope.codeInfo.uri) : canonicalFileKey(codeInfo.uri)
        return {
            role: 'prototype',
            linkedMethodKey: `${classKey}::${node.symbol.name}`
        }
    }
    if (node.symbol.kind === SymbolKind.Method) {
        const classInfo: MatlabClassInfo | undefined = codeInfo.globalScopeInfo.classScope ?? codeInfo.associatedClassInfo
        const methodInfo = classInfo?.functionScopes.get(node.symbol.name)
        const classdefUri = classInfo?.classdefInfo?.parentScope.codeInfo.uri
        const linkedMethodKey = classdefUri != null ? `${canonicalFileKey(classdefUri)}::${node.symbol.name}` : undefined
        if (isExternalClassMethodFile || methodInfo?.prototypeDeclaration != null) {
            return {
                role: 'implementation',
                linkedMethodKey
            }
        }
    }
    return { role: 'definition' }
}

function flattenPhysicalSymbolTree (codeInfo: MatlabCodeInfo, roots: readonly PhysicalSymbolNode[]): FlattenedPhysicalNode[] {
    const pathContext = parseMatlabPathContext(toCanonicalFileUri(codeInfo.uri))
    const isExternalClassMethodFile = pathContext.classFolder != null && !pathContext.isClassdefFile
    const out: FlattenedPhysicalNode[] = []

    const visit = (nodes: readonly PhysicalSymbolNode[], ancestors: readonly PhysicalSymbolNode[]): void => {
        for (const node of nodes) {
            const chain = [...ancestors, node]
            const segments = chain.map(nodeToSegment)
            const namePath = formatNamePathSegments(segments)
            const structuredQual = computeQualifiedSegmentsFromChain(pathContext, chain)
            const qualifiedName = structuredQual != null ? formatQualifiedSegments(structuredQual) : undefined
            const containerName = computeContainerNameFromChain(pathContext, chain)
            const { role, linkedMethodKey } = computeDeclarationRoleForNode(node, codeInfo, isExternalClassMethodFile)
            out.push({
                leaf: node,
                namePathSegments: segments,
                structuredQualifiedSegments: structuredQual,
                isPrivateFolder: pathContext.isPrivate,
                namePath,
                qualifiedName,
                containerName,
                declarationRole: role,
                linkedMethodKey
            })
            if (node.children.length > 0) {
                visit(node.children, chain)
            }
        }
    }

    visit(roots, [])
    return out
}
