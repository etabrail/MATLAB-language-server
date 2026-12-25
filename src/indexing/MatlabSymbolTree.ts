// Copyright 2026 The MathWorks, Inc.

import { DocumentSymbol, SymbolKind } from 'vscode-languageserver'
import {
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo
} from './FileInfoIndex'
import { getScopeUri, parseEventDeclarations, SourceIndex } from './MatlabSourceRecovery'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'

export interface MatlabPathContext {
    readonly packageParts: readonly string[]
    readonly classFolder: string | null
    readonly fileStem: string
    readonly isClassdefFile: boolean
    readonly isPrivate: boolean
}

export interface SymbolPathSegment {
    readonly name: string
    readonly overloadIndex?: number
}

export interface StructuredQualifiedSegments {
    readonly dotComponents: readonly SymbolPathSegment[]
    readonly slashComponents: readonly SymbolPathSegment[]
}

export interface PhysicalSymbolNode {
    readonly symbol: DocumentSymbol
    readonly overloadIndex?: number
    readonly isPrototype: boolean
    readonly children: readonly PhysicalSymbolNode[]
}

export const CLASS_MEMBER_KINDS = new Set<SymbolKind>([
    SymbolKind.Method,
    SymbolKind.Constructor,
    SymbolKind.Property,
    SymbolKind.Field,
    SymbolKind.Event,
    SymbolKind.EnumMember,
    SymbolKind.Constant
])

export const CALLABLE_KINDS = new Set<SymbolKind>([
    SymbolKind.Function,
    SymbolKind.Method,
    SymbolKind.Constructor
])

/**
 * Parses MATLAB `+package`, `@Class`, and `private/` folder context from a file URI or path.
 */
export function parseMatlabPathContext (uriOrFsPath: string): MatlabPathContext {
    const fsPath = tryGetNormalizedFsPath(uriOrFsPath) ?? FileNameUtils.getFilePathFromUri(uriOrFsPath)
    const parts = fsPath.split(/[/\\]+/).filter(p => p.length > 0 && p !== '.')
    if (parts.length === 0) {
        return {
            packageParts: [],
            classFolder: null,
            fileStem: '',
            isClassdefFile: false,
            isPrivate: false
        }
    }

    const filename = parts[parts.length - 1]
    const fileStem = filename.replace(/\.m$/i, '')
    const dirParts = parts.slice(0, -1)

    let isPrivate = false
    let classFolder: string | null = null
    const packagePartsRev: string[] = []

    const isPrivateDirSegment = (segment: string): boolean =>
        process.platform === 'win32' ? segment.toLowerCase() === 'private' : segment === 'private'

    let idx = dirParts.length - 1
    if (idx >= 0 && isPrivateDirSegment(dirParts[idx])) {
        isPrivate = true
        idx -= 1
    }

    if (idx >= 0 && dirParts[idx].startsWith('@') && dirParts[idx].length > 1) {
        classFolder = dirParts[idx].slice(1)
        idx -= 1
    }

    while (idx >= 0 && dirParts[idx].startsWith('+') && dirParts[idx].length > 1) {
        packagePartsRev.push(dirParts[idx].slice(1))
        idx -= 1
    }

    if (idx >= 0 && isPrivateDirSegment(dirParts[idx])) {
        isPrivate = true
    }

    const packageParts = packagePartsRev.reverse()
    const isClassdefFile = !isPrivate && classFolder != null && fileStem === classFolder
    return {
        packageParts,
        classFolder,
        fileStem,
        isClassdefFile,
        isPrivate
    }
}

interface RawPhysicalNode {
    readonly symbol: DocumentSymbol
    readonly isPrototype: boolean
    readonly children: RawPhysicalNode[]
}

function createFunctionSymbolNode (functionScopeInfo: MatlabFunctionScopeInfo): RawPhysicalNode {
    const childNodes: RawPhysicalNode[] = []
    functionScopeInfo.functionScopes.forEach(functionInfo => {
        if (functionInfo.functionScopeInfo != null) {
            childNodes.push(createFunctionSymbolNode(functionInfo.functionScopeInfo))
        }
    })

    const symbol = DocumentSymbol.create(
        functionScopeInfo.declarationNameId.name,
        undefined,
        functionScopeInfo.functionInfo.isMethod ? SymbolKind.Method : SymbolKind.Function,
        functionScopeInfo.range,
        functionScopeInfo.declarationNameId.range,
        childNodes.map(c => c.symbol)
    )
    return {
        symbol,
        isPrototype: false,
        children: childNodes
    }
}

function assignOverloadIndices (rawNodes: readonly RawPhysicalNode[]): PhysicalSymbolNode[] {
    const counts = new Map<string, number>()
    for (const node of rawNodes) {
        counts.set(node.symbol.name, (counts.get(node.symbol.name) ?? 0) + 1)
    }
    const seen = new Map<string, number>()
    return rawNodes.map(node => {
        const total = counts.get(node.symbol.name) ?? 0
        let overloadIndex: number | undefined
        if (total > 1) {
            overloadIndex = seen.get(node.symbol.name) ?? 0
            seen.set(node.symbol.name, overloadIndex + 1)
        }
        return {
            symbol: node.symbol,
            ...(overloadIndex != null ? { overloadIndex } : {}),
            isPrototype: node.isPrototype,
            children: assignOverloadIndices(node.children)
        }
    })
}

/**
 * Builds the physical, file-local hierarchical symbol tree for a single indexed MATLAB file,
 * assigning 0-based `overloadIndex` values only when lexical siblings share the same name.
 *
 * Strictly reflects declarations physically present in `codeInfo.uri` without pulling
 * unfiltered cross-file links from shared `MatlabClassInfo` aggregates.
 */
export function buildPhysicalFileSymbolTree (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): PhysicalSymbolNode[] {
    const roots: RawPhysicalNode[] = []

    const classdef: MatlabClassdefInfo | undefined = codeInfo.globalScopeInfo.classScope?.classdefInfo
    if (classdef != null) {
        const childNodes: RawPhysicalNode[] = []
        const classInfo = classdef.classInfo

        classInfo.enumerations.forEach(enumInfo => {
            childNodes.push({
                symbol: DocumentSymbol.create(enumInfo.name, undefined, SymbolKind.EnumMember, enumInfo.range, enumInfo.range),
                isPrototype: false,
                children: []
            })
        })
        classInfo.properties.forEach(propInfo => {
            childNodes.push({
                symbol: DocumentSymbol.create(propInfo.name, undefined, SymbolKind.Property, propInfo.range, propInfo.range),
                isPrototype: false,
                children: []
            })
        })
        if (sourceIndex != null && classdef.eventsBlocks.length > 0) {
            parseEventDeclarations(sourceIndex, classdef).forEach(eventInfo => {
                childNodes.push({
                    symbol: DocumentSymbol.create(eventInfo.name, undefined, SymbolKind.Event, eventInfo.range, eventInfo.range),
                    isPrototype: false,
                    children: []
                })
            })
        }

        const fileKey = canonicalFileKey(codeInfo.uri)
        classInfo.functionScopes.forEach(functionInfo => {
            const functionScopeInfo = functionInfo.functionScopeInfo
            if (functionScopeInfo != null && functionScopeInfo.parentScope === classdef) {
                childNodes.push(createFunctionSymbolNode(functionScopeInfo))
            } else if (
                functionInfo.prototypeDeclaration != null &&
                canonicalFileKey(functionInfo.prototypeDeclaration.uri) === fileKey
            ) {
                const proto = functionInfo.prototypeDeclaration
                childNodes.push({
                    symbol: DocumentSymbol.create(
                        proto.declarationNameId.name,
                        undefined,
                        SymbolKind.Method,
                        proto.range,
                        proto.declarationNameId.range
                    ),
                    isPrototype: true,
                    children: []
                })
            }
        })

        roots.push({
            symbol: DocumentSymbol.create(
                classdef.declarationNameId.name,
                undefined,
                SymbolKind.Class,
                classdef.range,
                classdef.declarationNameId.range,
                childNodes.map(c => c.symbol)
            ),
            isPrototype: false,
            children: childNodes
        })
    }

    const ownFileKey = canonicalFileKey(codeInfo.uri)
    codeInfo.globalScopeInfo.functionScopes.forEach(functionInfo => {
        if (
            functionInfo.functionScopeInfo != null &&
            canonicalFileKey(getScopeUri(functionInfo.functionScopeInfo)) === ownFileKey
        ) {
            roots.push(createFunctionSymbolNode(functionInfo.functionScopeInfo))
        }
    })

    codeInfo.sections.forEach(sectionInfo => {
        if (sectionInfo.isExplicit) {
            const sectionName = sectionInfo.name.length > 0
                ? sectionInfo.name
                : `Section (line ${sectionInfo.range.start.line + 1})`
            roots.push({
                symbol: DocumentSymbol.create(
                    sectionName,
                    undefined,
                    SymbolKind.Module,
                    sectionInfo.range,
                    sectionInfo.range
                ),
                isPrototype: false,
                children: []
            })
        }
    })

    return assignOverloadIndices(roots)
}

/**
 * Shared hierarchical document symbol builder used by `textDocument/documentSymbol`
 * and `MatlabSymbolCatalog`.
 *
 * Guarantees zero drift on class-block pseudo-symbol exclusion, `SymbolKind.Event`
 * declarations, nested functions, `get.`/`set.` accessors, and `@Class` prototypes.
 */
export function createHierarchicalDocumentSymbols (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): DocumentSymbol[] {
    return buildPhysicalFileSymbolTree(codeInfo, sourceIndex).map(node => node.symbol)
}

function formatPathSegment (seg: SymbolPathSegment): string {
    return seg.overloadIndex != null ? `${seg.name}[${seg.overloadIndex}]` : seg.name
}

function nodeToSegment (node: PhysicalSymbolNode): SymbolPathSegment {
    return node.overloadIndex != null
        ? { name: node.symbol.name, overloadIndex: node.overloadIndex }
        : { name: node.symbol.name }
}

function isQualifiedPathSymbol (node: PhysicalSymbolNode): boolean {
    const kind = node.symbol.kind
    return kind !== SymbolKind.Module &&
        kind !== SymbolKind.File &&
        kind !== SymbolKind.Package &&
        kind !== SymbolKind.Namespace
}

function computeRootQualifiedSegments (
    ctx: MatlabPathContext,
    node: PhysicalSymbolNode,
    packageSegments: readonly SymbolPathSegment[]
): StructuredQualifiedSegments | undefined {
    if (ctx.isPrivate || !isQualifiedPathSymbol(node)) {
        return undefined
    }

    const top = node.symbol
    if (top.kind === SymbolKind.Class) {
        return { dotComponents: [...packageSegments, nodeToSegment(node)], slashComponents: [] }
    }

    if (ctx.classFolder != null && !ctx.isClassdefFile) {
        const classDot: SymbolPathSegment[] = [...packageSegments, { name: ctx.classFolder }]
        if (!CALLABLE_KINDS.has(top.kind)) {
            return undefined
        }
        if (top.name === ctx.fileStem) {
            return { dotComponents: [...classDot, nodeToSegment(node)], slashComponents: [] }
        }
        return {
            dotComponents: [...classDot, { name: ctx.fileStem }],
            slashComponents: [nodeToSegment(node)]
        }
    }

    if (!CALLABLE_KINDS.has(top.kind) || (ctx.packageParts.length === 0 && ctx.classFolder == null)) {
        return undefined
    }
    if (top.name === ctx.fileStem) {
        return { dotComponents: [...packageSegments, nodeToSegment(node)], slashComponents: [] }
    }
    const ownerStem = ctx.isClassdefFile && ctx.classFolder != null ? ctx.classFolder : ctx.fileStem
    return {
        dotComponents: [...packageSegments, { name: ownerStem }],
        slashComponents: [nodeToSegment(node)]
    }
}

function extendQualifiedSegments (
    parentSegments: StructuredQualifiedSegments | undefined,
    node: PhysicalSymbolNode,
    isRootClassMember: boolean
): StructuredQualifiedSegments | undefined {
    if (parentSegments == null || !isQualifiedPathSymbol(node)) {
        return undefined
    }

    const segment = nodeToSegment(node)
    if (isRootClassMember) {
        return { dotComponents: [...parentSegments.dotComponents, segment], slashComponents: [] }
    }
    return {
        dotComponents: parentSegments.dotComponents,
        slashComponents: [...parentSegments.slashComponents, segment]
    }
}

function formatQualifiedSegments (segments: StructuredQualifiedSegments): string {
    const dotPart = segments.dotComponents.map(c => c.name).join('.')
    if (segments.slashComponents.length === 0) {
        return dotPart
    }
    const slashPart = segments.slashComponents.map(c => c.name).join('/')
    return `${dotPart}/${slashPart}`
}

export interface PhysicalSymbolPathInfo {
    readonly namePathSegments: readonly SymbolPathSegment[]
    readonly namePath: string
    readonly structuredQualifiedSegments: StructuredQualifiedSegments | undefined
    readonly qualifiedName: string | undefined
    readonly containerName: string
}

export function visitPhysicalSymbolTree<T> (
    roots: readonly PhysicalSymbolNode[],
    ctx: MatlabPathContext,
    visit: (
        node: PhysicalSymbolNode,
        path: PhysicalSymbolPathInfo,
        parentContext: T | undefined
    ) => T
): void {
    const packageSegments: SymbolPathSegment[] = ctx.packageParts.map(name => ({ name }))
    const rootContainerName = ctx.isPrivate
        ? 'private'
        : (ctx.classFolder != null && !ctx.isClassdefFile
                ? [...ctx.packageParts, ctx.classFolder].join('.')
                : ctx.packageParts.join('.'))

    const visitNodes = (
        nodes: readonly PhysicalSymbolNode[],
        parentContext: T | undefined,
        parentNode: PhysicalSymbolNode | undefined,
        parentPath: PhysicalSymbolPathInfo | undefined,
        parentRawNamePath: string,
        depth: number
    ): void => {
        for (const node of nodes) {
            const segment = nodeToSegment(node)
            const isRootClassMember = depth === 1 && parentNode?.symbol.kind === SymbolKind.Class && CLASS_MEMBER_KINDS.has(node.symbol.kind)
            const structuredQualifiedSegments = parentPath == null
                ? computeRootQualifiedSegments(ctx, node, packageSegments)
                : extendQualifiedSegments(parentPath.structuredQualifiedSegments, node, isRootClassMember)
            let qualifiedName: string | undefined
            if (structuredQualifiedSegments != null) {
                if (parentPath == null) {
                    qualifiedName = formatQualifiedSegments(structuredQualifiedSegments)
                } else if (parentPath.qualifiedName != null) {
                    qualifiedName = `${parentPath.qualifiedName}${isRootClassMember ? '.' : '/'}${node.symbol.name}`
                }
            }

            const formattedSegment = formatPathSegment(segment)
            const rawNamePath = parentPath == null ? node.symbol.name : `${parentRawNamePath}/${node.symbol.name}`
            const path: PhysicalSymbolPathInfo = {
                namePathSegments: parentPath == null ? [segment] : [...parentPath.namePathSegments, segment],
                namePath: parentPath == null ? formattedSegment : `${parentPath.namePath}/${formattedSegment}`,
                structuredQualifiedSegments,
                qualifiedName,
                containerName: parentPath == null ? rootContainerName : parentPath.qualifiedName ?? parentRawNamePath
            }
            const context = visit(node, path, parentContext)
            if (node.children.length > 0) {
                visitNodes(node.children, context, node, path, rawNamePath, depth + 1)
            }
        }
    }

    visitNodes(roots, undefined, undefined, undefined, '', 0)
}
