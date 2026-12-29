// Copyright 2026 The MathWorks, Inc.

import { Range, SymbolKind } from 'vscode-languageserver'
import type { MatlabClassInfo, MatlabCodeInfo } from './FileInfoIndex'
import { SourceIndex } from './MatlabSourceRecovery'
import {
    buildPhysicalFileSymbolTree,
    parseMatlabPathContext,
    PhysicalSymbolNode,
    StructuredQualifiedSegments,
    SymbolPathSegment,
    visitPhysicalSymbolTree
} from './MatlabSymbolTree'
import type { FileNavigationEntitySpec, NavigationDeclarationRole } from '../providers/navigation/MatlabNavigationProtocol'
import { canonicalFileKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'

/** Physical declarations and UTF-16 offsets for one indexed parse. */
export default class PhysicalFileAnalysis {
    private static readonly analyses = new WeakMap<MatlabCodeInfo, PhysicalFileAnalysis>()

    static forParse (codeInfo: MatlabCodeInfo, text: string): PhysicalFileAnalysis {
        const previous = this.analyses.get(codeInfo)
        if (previous?.text === text) return previous
        const analysis = new PhysicalFileAnalysis(codeInfo, text)
        this.analyses.set(codeInfo, analysis)
        return analysis
    }

    private nodes?: readonly FlattenedPhysicalNode[]
    private extent?: Range
    private entity?: FileNavigationEntitySpec

    constructor (
        readonly codeInfo: MatlabCodeInfo,
        private readonly text: string
    ) {}

    get sourceIndex (): SourceIndex {
        return SourceIndex.forNormalizedText(this.codeInfo, this.text)
    }

    get fileRange (): Range {
        // MATLAB excludes only the empty line introduced by the last newline.
        const end = this.text.endsWith('\n') ? this.text.length - 1 : this.text.length
        this.extent ??= this.sourceIndex.rangeFromOffsets(0, end)
        return this.extent
    }

    get fileEntity (): FileNavigationEntitySpec {
        if (this.entity == null) {
            const uri = toCanonicalFileUri(this.codeInfo.uri)
            const { fileStem, isPrivate, packageParts, classFolder, isClassdefFile } = parseMatlabPathContext(uri)
            const isExternalClassMethodFile = !isPrivate && classFolder != null && !isClassdefFile
            const containerName = isPrivate
                ? 'private'
                : (isExternalClassMethodFile ? [...packageParts, classFolder].join('.') : packageParts.join('.'))
            const range = this.fileRange
            this.entity = {
                entityKind: 'file',
                uri,
                name: fileStem,
                namePath: fileStem,
                containerName,
                symbolKind: SymbolKind.File,
                range,
                selectionRange: range,
                ...(!isPrivate && containerName.length > 0 ? { qualifiedName: `${containerName}.${fileStem}` } : {})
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

    visitPhysicalSymbolTree<undefined>(roots, pathContext, (node, path) => {
        const { role, linkedMethodKey } = computeDeclarationRoleForNode(node, codeInfo, isExternalClassMethodFile)
        out.push({
            leaf: node,
            ...path,
            isPrivateFolder: pathContext.isPrivate,
            declarationRole: role,
            linkedMethodKey
        })
        return undefined
    })
    return out
}
