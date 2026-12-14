// Copyright 2026 The MathWorks, Inc.

import { DocumentSymbol, Range, SymbolKind } from 'vscode-languageserver'
import {
    MatlabClassdefInfo,
    MatlabCodeInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo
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

export interface MatlabWorkspaceSymbolEntry {
    readonly uri: string
    readonly name: string
    readonly namePath: string
    readonly qualifiedName?: string
    readonly containerName: string
    readonly kind: SymbolKind
    readonly range: Range
    readonly selectionRange: Range
    readonly isPrototype: boolean
    readonly hasConcreteSibling: boolean
    readonly isPrivateFolder: boolean
}

const CLASS_MEMBER_KINDS = new Set<SymbolKind>([
    SymbolKind.Method,
    SymbolKind.Constructor,
    SymbolKind.Property,
    SymbolKind.Field,
    SymbolKind.Event,
    SymbolKind.EnumMember,
    SymbolKind.Constant
])

const CALLABLE_KINDS = new Set<SymbolKind>([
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

interface InternalSymbolNode {
    readonly symbol: DocumentSymbol
    readonly isPrototype: boolean
    readonly hasConcreteSibling: boolean
    readonly children: InternalSymbolNode[]
}

function getFunctionScopeOwnerUri (fnScope: MatlabFunctionScopeInfo): string {
    let parent = fnScope.parentScope
    while (!(parent instanceof MatlabGlobalScopeInfo)) {
        parent = parent.parentScope
    }
    return parent.codeInfo.uri
}

function createFunctionSymbolNode (functionScopeInfo: MatlabFunctionScopeInfo): InternalSymbolNode {
    const childNodes: InternalSymbolNode[] = []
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
        hasConcreteSibling: false,
        children: childNodes
    }
}

function buildInternalSymbolTree (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): InternalSymbolNode[] {
    const roots: InternalSymbolNode[] = []

    const classdef: MatlabClassdefInfo | undefined = codeInfo.globalScopeInfo.classScope?.classdefInfo
    if (classdef != null) {
        const childNodes: InternalSymbolNode[] = []
        const classInfo = classdef.classInfo

        classInfo.enumerations.forEach(enumInfo => {
            childNodes.push({
                symbol: DocumentSymbol.create(enumInfo.name, undefined, SymbolKind.EnumMember, enumInfo.range, enumInfo.range),
                isPrototype: false,
                hasConcreteSibling: false,
                children: []
            })
        })
        classInfo.properties.forEach(propInfo => {
            childNodes.push({
                symbol: DocumentSymbol.create(propInfo.name, undefined, SymbolKind.Property, propInfo.range, propInfo.range),
                isPrototype: false,
                hasConcreteSibling: false,
                children: []
            })
        })
        if (sourceIndex != null && classdef.eventsBlocks.length > 0) {
            parseEventDeclarations(sourceIndex, classdef).forEach(eventInfo => {
                childNodes.push({
                    symbol: DocumentSymbol.create(eventInfo.name, undefined, SymbolKind.Event, eventInfo.range, eventInfo.range),
                    isPrototype: false,
                    hasConcreteSibling: false,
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
                const hasConcreteSibling =
                    functionScopeInfo != null &&
                    canonicalFileKey(getFunctionScopeOwnerUri(functionScopeInfo)) !== fileKey
                childNodes.push({
                    symbol: DocumentSymbol.create(
                        proto.declarationNameId.name,
                        undefined,
                        SymbolKind.Method,
                        proto.range,
                        proto.declarationNameId.range
                    ),
                    isPrototype: true,
                    hasConcreteSibling,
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
            hasConcreteSibling: false,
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
                hasConcreteSibling: false,
                children: []
            })
        }
    })

    return roots
}

/**
 * Shared hierarchical document symbol builder used by both `textDocument/documentSymbol`
 * and workspace symbol indexing (`workspace/symbol`, `matlab/workspaceSymbolsWithStatus`).
 *
 * Guarantees zero drift on class-block pseudo-symbol exclusion, `SymbolKind.Event`
 * declarations, nested functions, `get.`/`set.` accessors, and `@Class` prototypes.
 */
export function createHierarchicalDocumentSymbols (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): DocumentSymbol[] {
    return buildInternalSymbolTree(codeInfo, sourceIndex).map(node => node.symbol)
}

function computeQualifiedNameFromChain (
    ctx: MatlabPathContext,
    chain: readonly DocumentSymbol[]
): string | undefined {
    if (ctx.isPrivate || chain.length === 0) {
        return undefined
    }
    const leaf = chain[chain.length - 1]
    if (leaf.kind === SymbolKind.Module || leaf.kind === SymbolKind.File || leaf.kind === SymbolKind.Package) {
        return undefined
    }

    const top = chain[0]
    const pkgPrefix = ctx.packageParts.length > 0 ? `${ctx.packageParts.join('.')}.` : ''

    // Case 1: Top-level classdef
    if (top.kind === SymbolKind.Class) {
        const classQual = `${pkgPrefix}${top.name}`
        if (chain.length === 1) {
            return classQual
        }
        const member = chain[1]
        if (CLASS_MEMBER_KINDS.has(member.kind)) {
            const memberQual = `${classQual}.${member.name}`
            if (chain.length === 2) {
                return memberQual
            }
            return `${memberQual}/${chain.slice(2).map(c => c.name).join('/')}`
        }
        return `${classQual}/${chain.slice(1).map(c => c.name).join('/')}`
    }

    // Case 2: External `@Class/method.m` file
    if (ctx.classFolder != null && !ctx.isClassdefFile) {
        const classQual = `${pkgPrefix}${ctx.classFolder}`
        if (CALLABLE_KINDS.has(top.kind) && top.name === ctx.fileStem) {
            const methodQual = `${classQual}.${top.name}`
            if (chain.length === 1) {
                return methodQual
            }
            return `${methodQual}/${chain.slice(1).map(c => c.name).join('/')}`
        }
        if (CALLABLE_KINDS.has(top.kind)) {
            return `${classQual}.${ctx.fileStem}/${chain.map(c => c.name).join('/')}`
        }
        return undefined
    }

    // Case 3: Top-level function (primary function or file-local helper)
    if (CALLABLE_KINDS.has(top.kind)) {
        const hasNamespace = ctx.packageParts.length > 0 || ctx.classFolder != null
        if (!hasNamespace) {
            return undefined
        }
        if (top.name === ctx.fileStem) {
            const primaryQual = `${pkgPrefix}${top.name}`
            if (chain.length === 1) {
                return primaryQual
            }
            return `${primaryQual}/${chain.slice(1).map(c => c.name).join('/')}`
        }
        const ownerStem = ctx.isClassdefFile && ctx.classFolder != null ? ctx.classFolder : ctx.fileStem
        const ownerQual = `${pkgPrefix}${ownerStem}`
        return `${ownerQual}/${chain.map(c => c.name).join('/')}`
    }

    return undefined
}

function computeContainerNameFromChain (
    ctx: MatlabPathContext,
    chain: readonly DocumentSymbol[]
): string {
    if (chain.length > 1) {
        const parentChain = chain.slice(0, -1)
        const parentQual = computeQualifiedNameFromChain(ctx, parentChain)
        return parentQual ?? parentChain.map(c => c.name).join('/')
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

/**
 * Flattens a single indexed MATLAB file's shared hierarchical symbol tree into
 * `MatlabWorkspaceSymbolEntry` entries with package/class qualification metadata.
 */
export function collectWorkspaceSymbolEntriesForFile (
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null = null
): MatlabWorkspaceSymbolEntry[] {
    const ctx = parseMatlabPathContext(codeInfo.uri)
    const tree = buildInternalSymbolTree(codeInfo, sourceIndex)
    const entries: MatlabWorkspaceSymbolEntry[] = []

    const visit = (node: InternalSymbolNode, ancestors: readonly DocumentSymbol[]): void => {
        const chain = [...ancestors, node.symbol]
        const namePath = chain.map(s => s.name).join('/')
        const qualifiedName = computeQualifiedNameFromChain(ctx, chain)
        const containerName = computeContainerNameFromChain(ctx, chain)

        entries.push({
            uri: codeInfo.uri,
            name: node.symbol.name,
            namePath,
            ...(qualifiedName != null ? { qualifiedName } : {}),
            containerName,
            kind: node.symbol.kind,
            range: node.symbol.range,
            selectionRange: node.symbol.selectionRange,
            isPrototype: node.isPrototype,
            hasConcreteSibling: node.hasConcreteSibling,
            isPrivateFolder: ctx.isPrivate
        })

        for (const child of node.children) {
            visit(child, chain)
        }
    }

    for (const root of tree) {
        visit(root, [])
    }

    return entries
}
