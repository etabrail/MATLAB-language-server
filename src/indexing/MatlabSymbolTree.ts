// Copyright 2026 The MathWorks, Inc.

import { DocumentSymbol, SymbolKind } from 'vscode-languageserver'
import {
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo
} from './FileInfoIndex'
import { parseEventDeclarations, SourceIndex } from './MatlabSourceRecovery'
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

    let idx = dirParts.length - 1
    if (idx >= 0 && dirParts[idx] === 'private') {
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

    if (idx >= 0 && dirParts[idx] === 'private') {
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

    codeInfo.globalScopeInfo.functionScopes.forEach(functionInfo => {
        if (functionInfo.functionScopeInfo != null) {
            roots.push(createFunctionSymbolNode(functionInfo.functionScopeInfo))
        }
    })

    codeInfo.sections.forEach(sectionInfo => {
        if (sectionInfo.isExplicit) {
            roots.push({
                symbol: DocumentSymbol.create(
                    sectionInfo.name,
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

export function formatPathSegment (seg: SymbolPathSegment): string {
    return seg.overloadIndex != null ? `${seg.name}[${seg.overloadIndex}]` : seg.name
}

export function formatNamePathSegments (segments: readonly SymbolPathSegment[]): string {
    return segments.map(formatPathSegment).join('/')
}

export function nodeToSegment (node: PhysicalSymbolNode): SymbolPathSegment {
    return node.overloadIndex != null
        ? { name: node.symbol.name, overloadIndex: node.overloadIndex }
        : { name: node.symbol.name }
}

/**
 * Computes structured MATLAB qualified segments (`dotComponents` + `slashComponents`)
 * from a file's path context and a lexical symbol chain, preserving opaque dotted names
 * such as `get.Prop`, `set.Prop`, and converter methods (`pkg.Type`).
 */
export function computeQualifiedSegmentsFromChain (
    ctx: MatlabPathContext,
    chain: readonly PhysicalSymbolNode[]
): StructuredQualifiedSegments | undefined {
    if (ctx.isPrivate || chain.length === 0) {
        return undefined
    }
    const leaf = chain[chain.length - 1].symbol
    if (
        leaf.kind === SymbolKind.Module ||
        leaf.kind === SymbolKind.File ||
        leaf.kind === SymbolKind.Package ||
        leaf.kind === SymbolKind.Namespace
    ) {
        return undefined
    }

    const topNode = chain[0]
    const top = topNode.symbol
    const pkgComps: SymbolPathSegment[] = ctx.packageParts.map(name => ({ name }))

    // Case 1: Top-level classdef
    if (top.kind === SymbolKind.Class) {
        const classDot: SymbolPathSegment[] = [...pkgComps, nodeToSegment(topNode)]
        if (chain.length === 1) {
            return { dotComponents: classDot, slashComponents: [] }
        }
        const memberNode = chain[1]
        if (CLASS_MEMBER_KINDS.has(memberNode.symbol.kind)) {
            const memberDot: SymbolPathSegment[] = [...classDot, nodeToSegment(memberNode)]
            if (chain.length === 2) {
                return { dotComponents: memberDot, slashComponents: [] }
            }
            return {
                dotComponents: memberDot,
                slashComponents: chain.slice(2).map(nodeToSegment)
            }
        }
        return {
            dotComponents: classDot,
            slashComponents: chain.slice(1).map(nodeToSegment)
        }
    }

    // Case 2: External `@Class/method.m` file
    if (ctx.classFolder != null && !ctx.isClassdefFile) {
        const classDot: SymbolPathSegment[] = [...pkgComps, { name: ctx.classFolder }]
        if (CALLABLE_KINDS.has(top.kind) && top.name === ctx.fileStem) {
            const methodDot: SymbolPathSegment[] = [...classDot, nodeToSegment(topNode)]
            if (chain.length === 1) {
                return { dotComponents: methodDot, slashComponents: [] }
            }
            return {
                dotComponents: methodDot,
                slashComponents: chain.slice(1).map(nodeToSegment)
            }
        }
        if (CALLABLE_KINDS.has(top.kind)) {
            return {
                dotComponents: [...classDot, { name: ctx.fileStem }],
                slashComponents: chain.map(nodeToSegment)
            }
        }
        return undefined
    }

    // Case 3: Top-level callable (primary function or file-local helper)
    if (CALLABLE_KINDS.has(top.kind)) {
        const hasNamespace = ctx.packageParts.length > 0 || ctx.classFolder != null
        if (!hasNamespace) {
            return undefined
        }
        if (top.name === ctx.fileStem) {
            const primaryDot: SymbolPathSegment[] = [...pkgComps, nodeToSegment(topNode)]
            if (chain.length === 1) {
                return { dotComponents: primaryDot, slashComponents: [] }
            }
            return {
                dotComponents: primaryDot,
                slashComponents: chain.slice(1).map(nodeToSegment)
            }
        }
        const ownerStem = ctx.isClassdefFile && ctx.classFolder != null ? ctx.classFolder : ctx.fileStem
        return {
            dotComponents: [...pkgComps, { name: ownerStem }],
            slashComponents: chain.map(nodeToSegment)
        }
    }

    return undefined
}

export function formatQualifiedSegments (segments: StructuredQualifiedSegments): string {
    const dotPart = segments.dotComponents.map(c => c.name).join('.')
    if (segments.slashComponents.length === 0) {
        return dotPart
    }
    const slashPart = segments.slashComponents.map(c => c.name).join('/')
    return `${dotPart}/${slashPart}`
}

export function computeContainerNameFromChain (
    ctx: MatlabPathContext,
    chain: readonly PhysicalSymbolNode[]
): string {
    if (chain.length > 1) {
        const parentChain = chain.slice(0, -1)
        const parentSegs = computeQualifiedSegmentsFromChain(ctx, parentChain)
        return parentSegs != null
            ? formatQualifiedSegments(parentSegs)
            : parentChain.map(c => c.symbol.name).join('/')
    }
    if (ctx.isPrivate) {
        return 'private'
    }
    if (ctx.classFolder != null && !ctx.isClassdefFile) {
        return ctx.packageParts.length > 0
            ? `${ctx.packageParts.join('.')}.${ctx.classFolder}`
            : ctx.classFolder
    }
    return ctx.packageParts.join('.')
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
    const chain: PhysicalSymbolNode[] = []
    const segments: SymbolPathSegment[] = []

    const visitNodes = (nodes: readonly PhysicalSymbolNode[], parentContext: T | undefined): void => {
        for (const node of nodes) {
            chain.push(node)
            segments.push(nodeToSegment(node))

            const structuredQualifiedSegments = computeQualifiedSegmentsFromChain(ctx, chain)
            const path: PhysicalSymbolPathInfo = {
                namePathSegments: segments.slice(),
                namePath: formatNamePathSegments(segments),
                structuredQualifiedSegments,
                qualifiedName: structuredQualifiedSegments != null ? formatQualifiedSegments(structuredQualifiedSegments) : undefined,
                containerName: computeContainerNameFromChain(ctx, chain)
            }
            const context = visit(node, path, parentContext)
            if (node.children.length > 0) {
                visitNodes(node.children, context)
            }

            chain.pop()
            segments.pop()
        }
    }

    visitNodes(roots, undefined)
}
