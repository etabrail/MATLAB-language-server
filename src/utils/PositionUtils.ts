// Copyright 2022 - 2025 The MathWorks, Inc.

import { DocumentSymbol, Location, Position, Range, SymbolInformation, TextDocumentEdit, TextDocuments, TextEdit, TypeHierarchyItem, WorkspaceEdit } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { canonicalFileKey } from './CanonicalUriUtils'

/**
 * Determines whether two positions are equivalent.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A and position B represent the same position
 */
export function arePositionsEqual (a: Position, b: Position): boolean {
    return a.line === b.line && a.character === b.character
}

/**
 * Determines whether a position is less than another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A is before position B
 */
export function isPositionLessThan (a: Position, b: Position): boolean {
    return comparePositions(a, b) < 0
}

/**
 * Determines whether a position is less than or equal to another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns true if position A is before position B, or the same position
 */
export function isPositionLessThanOrEqualTo (a: Position, b: Position): boolean {
    return comparePositions(a, b) <= 0
}

/**
 * Determines whether a position is greater than another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns True if position A is after position B
 */
export function isPositionGreaterThan (a: Position, b: Position): boolean {
    return comparePositions(a, b) > 0
}

/**
 * Determines whether a position is greater than or equal to another position.
 *
 * @param a The first position
 * @param b The second position
 * @returns True if position A is after position B, or the same position
 */
export function isPositionGreaterThanOrEqualTo (a: Position, b: Position): boolean {
    return comparePositions(a, b) >= 0
}

/**
 * Determines whether a position is within a given range.
 *
 * @param position The position
 * @param range The range
 * @returns True if the position is within the given range; false otherwise
 */
export function isPositionWithinRange (position: Position, range: Range): boolean {
    return isPositionGreaterThanOrEqualTo(position, range.start) && isPositionLessThanOrEqualTo(position, range.end)
}

function comparePositions (a: Position, b: Position): number {
    if (a.line !== b.line) {
        return a.line - b.line
    }
    if (a.character === b.character) {
        return 0
    }
    return a.character - b.character
}

/**
 * Returns true if the given LSP TextDocument begins with a UTF-8 BOM (U+FEFF).
 */
export function hasUtf8Bom (textDocument: TextDocument | undefined): boolean {
    return textDocument?.getText().startsWith('\uFEFF') === true
}

/**
 * Translates an LSP position from an open TextDocument (which retains leading U+FEFF at (0, 0))
 * into BOM-stripped analysis coordinates. Returns null if the cursor is on the BOM itself at (0, 0).
 */
export function lspPositionToAnalysisPosition (position: Position, hasBom: boolean): Position | null {
    if (!hasBom || position.line !== 0) {
        return position
    }
    if (position.character === 0) {
        return null
    }
    return Position.create(0, position.character - 1)
}

/**
 * Shifts line-0 columns of a BOM-stripped analysis Range by +1 to match standard LSP TextDocument
 * coordinates when the document starts with U+FEFF.
 */
export function shiftLineZeroRangeForBom (range: Range, hasBom: boolean): Range {
    if (!hasBom || (range.start.line !== 0 && range.end.line !== 0)) {
        return range
    }
    return Range.create(
        Position.create(range.start.line, range.start.line === 0 ? range.start.character + 1 : range.start.character),
        Position.create(range.end.line, range.end.line === 0 ? range.end.character + 1 : range.end.character)
    )
}

function isOpenDocumentWithBom (uri: string, documentManager: TextDocuments<TextDocument>): boolean {
    const direct = documentManager.get(uri)
    if (direct != null) {
        return hasUtf8Bom(direct)
    }
    const targetKey = canonicalFileKey(uri)
    for (const doc of documentManager.all()) {
        if (canonicalFileKey(doc.uri) === targetKey) {
            return hasUtf8Bom(doc)
        }
    }
    return false
}

export function shiftLocationsForOpenBom (
    locations: Location[],
    documentManager: TextDocuments<TextDocument>
): Location[] {
    return locations.map(loc => {
        if (!isOpenDocumentWithBom(loc.uri, documentManager)) {
            return loc
        }
        const shifted = shiftLineZeroRangeForBom(loc.range, true)
        return shifted === loc.range ? loc : Location.create(loc.uri, shifted)
    })
}

export function shiftDocumentSymbolsForBom (
    symbols: DocumentSymbol[],
    hasBom: boolean
): DocumentSymbol[] {
    if (!hasBom) {
        return symbols
    }
    const shiftOne = (sym: DocumentSymbol): DocumentSymbol => ({
        ...sym,
        range: shiftLineZeroRangeForBom(sym.range, true),
        selectionRange: shiftLineZeroRangeForBom(sym.selectionRange, true),
        ...(sym.children != null ? { children: sym.children.map(shiftOne) } : {})
    })
    return symbols.map(shiftOne)
}

export function shiftSymbolInformationsForBom (
    symbols: SymbolInformation[],
    hasBom: boolean
): SymbolInformation[] {
    if (!hasBom) {
        return symbols
    }
    return symbols.map(sym => {
        const shifted = shiftLineZeroRangeForBom(sym.location.range, true)
        return shifted === sym.location.range
            ? sym
            : { ...sym, location: Location.create(sym.location.uri, shifted) }
    })
}

export function shiftTypeHierarchyItemsForOpenBom (
    items: TypeHierarchyItem[],
    documentManager: TextDocuments<TextDocument>
): TypeHierarchyItem[] {
    return items.map(item => {
        if (!isOpenDocumentWithBom(item.uri, documentManager)) {
            return item
        }
        return {
            ...item,
            range: shiftLineZeroRangeForBom(item.range, true),
            selectionRange: shiftLineZeroRangeForBom(item.selectionRange, true)
        }
    })
}

export function shiftWorkspaceEditForOpenBom (
    edit: WorkspaceEdit,
    documentManager: TextDocuments<TextDocument>
): WorkspaceEdit {
    let changed = false
    const nextEdit: WorkspaceEdit = { ...edit }

    if (edit.documentChanges != null) {
        const nextDocChanges = edit.documentChanges.map(change => {
            if (!('textDocument' in change) || !Array.isArray(change.edits)) {
                return change
            }
            const tde: TextDocumentEdit = change
            if (!isOpenDocumentWithBom(tde.textDocument.uri, documentManager)) {
                return change
            }
            let editsChanged = false
            const shiftedEdits: TextEdit[] = tde.edits.map(te => {
                const shiftedRange = shiftLineZeroRangeForBom(te.range, true)
                if (shiftedRange === te.range) {
                    return te
                }
                editsChanged = true
                return { ...te, range: shiftedRange }
            })
            if (!editsChanged) {
                return change
            }
            changed = true
            return { ...tde, edits: shiftedEdits }
        })
        if (changed) {
            nextEdit.documentChanges = nextDocChanges
        }
    }

    if (edit.changes != null) {
        const nextChanges: Record<string, TextEdit[]> = {}
        let changesModified = false
        for (const [uri, edits] of Object.entries(edit.changes)) {
            if (!isOpenDocumentWithBom(uri, documentManager)) {
                nextChanges[uri] = edits
                continue
            }
            let fileModified = false
            const shifted = edits.map(te => {
                const shiftedRange = shiftLineZeroRangeForBom(te.range, true)
                if (shiftedRange === te.range) {
                    return te
                }
                fileModified = true
                return { ...te, range: shiftedRange }
            })
            if (fileModified) {
                changesModified = true
                nextChanges[uri] = shifted
            } else {
                nextChanges[uri] = edits
            }
        }
        if (changesModified) {
            changed = true
            nextEdit.changes = nextChanges
        }
    }

    return changed ? nextEdit : edit
}
