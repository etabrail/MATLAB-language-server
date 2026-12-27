// Copyright 2026 The MathWorks, Inc.

import { Position, Range } from 'vscode-languageserver'
import { MatlabFunctionScopeInfo, MatlabGlobalScopeInfo, NamedRange } from '../../indexing/FileInfoIndex'
import {
    getBlockCommentMarkerOnLine,
    isTransposeQuote,
    parsePersistentDeclarations,
    readDottedIdentifierAt,
    readIdentifierAt,
    ScopeImportTable,
    ScopedVisitContext,
    skipBlockCommentFromLineStart,
    skipDoubleQuotedString,
    skipHorizontalWhitespaceAndContinuations,
    skipSingleQuotedCharVector,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import { isPositionWithinRange } from '../../utils/PositionUtils'

const IDENT_START_RE = /[A-Za-z]/
const IDENT_CONT_RE = /[A-Za-z0-9_]/
const MATLAB_CONTROL_KEYWORDS = new Set([
    'break', 'case', 'catch', 'classdef', 'continue', 'else', 'elseif', 'end',
    'for', 'function', 'global', 'if', 'otherwise', 'parfor', 'persistent',
    'return', 'spmd', 'switch', 'try', 'while'
])

/**
 * Inspects `arguments` blocks in `scope` for declarations of `varName`, checking both
 * explicit class type annotations and default value initializers (`varName = expr`).
 *
 * Returns:
 * - `'non_struct'` if any declaration gives `varName` an explicit non-`struct` class type
 *   or a default initializer that is not provably `struct` / `struct(...)` (or if `sourceIndex`
 *   is unavailable while `argumentsBlocks` exist).
 * - `'struct'` if a declaration explicitly types or initializes `varName` as `struct`.
 * - `'none'` otherwise (including Name-Value field declarations like `options.field = 1`).
 */
export function inspectArgumentsDefaultInitializer (
    varName: string,
    scope: MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null
): 'none' | 'struct' | 'non_struct' {
    if (scope.argumentsBlocks.length === 0) {
        return 'none'
    }
    if (sourceIndex == null) {
        return 'non_struct'
    }
    const text = sourceIndex.text
    let sawStruct = false

    for (const argBlock of scope.argumentsBlocks) {
        const startOffset = sourceIndex.positionToOffset(argBlock.start)
        const endOffset = sourceIndex.positionToOffset(argBlock.end)
        const kw = readIdentifierAt(text, startOffset)
        if (kw == null || kw.name !== 'arguments') {
            continue
        }

        // Advance past `arguments` and optional attributes `(Input)` / `(Repeating)` / `(Output)`
        let bodyStart = kw.endOffset
        const wsAfterKw = skipHorizontalWhitespaceAndContinuations(text, bodyStart)
        if (wsAfterKw.unterminatedContinuation) {
            return 'non_struct'
        }
        bodyStart = wsAfterKw.offset
        if (bodyStart < endOffset && text[bodyStart] === '(') {
            const afterAttr = skipBalancedParens(text, bodyStart)
            if (afterAttr < 0 || afterAttr > endOffset) {
                return 'non_struct'
            }
            bodyStart = afterAttr
            const wsAfterAttr = skipHorizontalWhitespaceAndContinuations(text, bodyStart)
            if (wsAfterAttr.unterminatedContinuation) {
                return 'non_struct'
            }
            bodyStart = wsAfterAttr.offset
        }
        if (bodyStart < endOffset && text[bodyStart] === '%') {
            while (bodyStart < endOffset && text[bodyStart] !== '\n') {
                bodyStart += 1
            }
        }
        if (bodyStart < endOffset && (text[bodyStart] === ';' || text[bodyStart] === ',' || text[bodyStart] === '\n')) {
            bodyStart += 1
        }

        // Trim trailing `end` keyword
        let bodyEnd = endOffset
        while (bodyEnd > bodyStart && /\s/.test(text[bodyEnd - 1])) {
            bodyEnd -= 1
        }
        if (
            bodyEnd - 3 >= bodyStart &&
            text.slice(bodyEnd - 3, bodyEnd) === 'end' &&
            (bodyEnd - 3 === bodyStart || !IDENT_CONT_RE.test(text[bodyEnd - 4]))
        ) {
            bodyEnd -= 3
        }
        if (bodyEnd <= bodyStart) {
            continue
        }

        // Split block body into logical statements (stripping comments and joining `...` continuations)
        const statements: string[] = []
        let buf = ''
        let depth = 0
        let i = bodyStart
        while (i < bodyEnd) {
            const ch = text[i]
            if (ch === '"') {
                const start = i
                i += 1
                while (i < bodyEnd && text[i] !== '\n') {
                    if (text[i] === '"') {
                        if (text[i + 1] === '"') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                buf += text.slice(start, i)
                continue
            }
            if (ch === '\'') {
                const prev = i > bodyStart ? text[i - 1] : ''
                const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
                if (!isTranspose) {
                    const start = i
                    i += 1
                    while (i < bodyEnd && text[i] !== '\n') {
                        if (text[i] === '\'') {
                            if (text[i + 1] === '\'') {
                                i += 2
                                continue
                            }
                            i += 1
                            break
                        }
                        i += 1
                    }
                    buf += text.slice(start, i)
                    continue
                }
            }
            if (ch === '%') {
                // Handle MATLAB block comments (`%{` alone on a line ... `%}` alone on a line)
                const lineStart = text.lastIndexOf('\n', i - 1) + 1
                const lineEndIdx = text.indexOf('\n', i)
                const lineEnd = lineEndIdx < 0 || lineEndIdx > bodyEnd ? bodyEnd : lineEndIdx
                if (text.slice(lineStart, lineEnd).trim() === '%{') {
                    let blockDepth = 1
                    i = lineEnd < bodyEnd ? lineEnd + 1 : bodyEnd
                    while (i < bodyEnd && blockDepth > 0) {
                        const nextNl = text.indexOf('\n', i)
                        const curEnd = nextNl < 0 || nextNl > bodyEnd ? bodyEnd : nextNl
                        const trimmedLine = text.slice(i, curEnd).trim()
                        if (trimmedLine === '%{') {
                            blockDepth += 1
                        } else if (trimmedLine === '%}') {
                            blockDepth -= 1
                        }
                        i = curEnd < bodyEnd ? curEnd + 1 : bodyEnd
                    }
                    continue
                }
                while (i < bodyEnd && text[i] !== '\n') {
                    i += 1
                }
                continue
            }
            if (text.startsWith('...', i)) {
                while (i < bodyEnd && text[i] !== '\n') {
                    i += 1
                }
                if (i < bodyEnd && text[i] === '\n') {
                    i += 1
                }
                buf += ' '
                continue
            }
            if (ch === '(' || ch === '[' || ch === '{') {
                depth += 1
                buf += ch
                i += 1
                continue
            }
            if (ch === ')' || ch === ']' || ch === '}') {
                depth = Math.max(0, depth - 1)
                buf += ch
                i += 1
                continue
            }
            if (depth === 0 && (ch === '\n' || ch === ';' || ch === ',')) {
                const trimmed = buf.trim()
                if (trimmed.length > 0) {
                    statements.push(trimmed)
                }
                buf = ''
                i += 1
                continue
            }
            buf += ch
            i += 1
        }
        const trailing = buf.trim()
        if (trailing.length > 0) {
            statements.push(trailing)
        }

        for (const stmt of statements) {
            const leadingId = readIdentifierAt(stmt, 0)
            if (leadingId == null || leadingId.name !== varName) {
                continue
            }
            let pos = leadingId.endOffset
            while (pos < stmt.length && (stmt[pos] === ' ' || stmt[pos] === '\t')) {
                pos += 1
            }
            // Name-Value struct field syntax (`options.field = ...`): does not initialize/type root `options`
            if (stmt[pos] === '.') {
                continue
            }

            // Locate top-level default initializer `=`
            let eqIdx = -1
            let scanDepth = 0
            let k = pos
            while (k < stmt.length) {
                const ch = stmt[k]
                if (ch === '"') {
                    k += 1
                    while (k < stmt.length) {
                        if (stmt[k] === '"') {
                            if (stmt[k + 1] === '"') {
                                k += 2
                                continue
                            }
                            k += 1
                            break
                        }
                        k += 1
                    }
                    continue
                }
                if (ch === '\'') {
                    const prev = k > 0 ? stmt[k - 1] : ''
                    const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
                    if (!isTranspose) {
                        k += 1
                        while (k < stmt.length) {
                            if (stmt[k] === '\'') {
                                if (stmt[k + 1] === '\'') {
                                    k += 2
                                    continue
                                }
                                k += 1
                                break
                            }
                            k += 1
                        }
                        continue
                    }
                }
                if (ch === '(' || ch === '[' || ch === '{') {
                    scanDepth += 1
                } else if (ch === ')' || ch === ']' || ch === '}') {
                    scanDepth = Math.max(0, scanDepth - 1)
                } else if (
                    scanDepth === 0 &&
                    ch === '=' &&
                    stmt[k + 1] !== '=' &&
                    (k === 0 || (stmt[k - 1] !== '~' && stmt[k - 1] !== '<' && stmt[k - 1] !== '>'))
                ) {
                    eqIdx = k
                    break
                }
                k += 1
            }

            // Check optional explicit class type in declaration portion: `varName (dims)? ClassName ({validators})?`
            const declPart = (eqIdx >= 0 ? stmt.slice(pos, eqIdx) : stmt.slice(pos)).trim()
            let declPos = 0
            if (declPart[declPos] === '(') {
                const afterDim = skipBalancedParens(declPart, declPos)
                if (afterDim < 0) {
                    return 'non_struct'
                }
                declPos = afterDim
                while (declPos < declPart.length && (declPart[declPos] === ' ' || declPart[declPos] === '\t')) {
                    declPos += 1
                }
            }
            if (declPos < declPart.length && IDENT_START_RE.test(declPart[declPos])) {
                let typeEnd = declPos + 1
                while (typeEnd < declPart.length && (IDENT_CONT_RE.test(declPart[typeEnd]) || declPart[typeEnd] === '.')) {
                    typeEnd += 1
                }
                const declaredType = declPart.slice(declPos, typeEnd)
                if (declaredType.toLowerCase() !== 'struct') {
                    return 'non_struct'
                }
                sawStruct = true
            }

            if (eqIdx >= 0) {
                const rhs = stmt.slice(eqIdx + 1).trim()
                const rhsId = readIdentifierAt(rhs, 0)
                if (rhsId == null || rhsId.name.toLowerCase() !== 'struct') {
                    return 'non_struct'
                }
                let afterRhsId = rhsId.endOffset
                while (afterRhsId < rhs.length && (rhs[afterRhsId] === ' ' || rhs[afterRhsId] === '\t')) {
                    afterRhsId += 1
                }
                if (afterRhsId === rhs.length) {
                    sawStruct = true
                } else if (rhs[afterRhsId] === '(') {
                    const afterParen = skipBalancedParens(rhs, afterRhsId)
                    if (afterParen < 0 || rhs.slice(afterParen).trim().length > 0) {
                        return 'non_struct'
                    }
                    sawStruct = true
                } else {
                    return 'non_struct'
                }
            }
        }
    }

    return sawStruct ? 'struct' : 'none'
}

function skipBalancedParens (text: string, openOffset: number): number {
    if (text[openOffset] !== '(') {
        return -1
    }
    let depth = 0
    let i = openOffset
    while (i < text.length) {
        const ch = text[i]
        if (ch === '"') {
            i += 1
            while (i < text.length && text[i] !== '\n') {
                if (text[i] === '"') {
                    if (text[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? text[i - 1] : ''
            const isTranspose = IDENT_CONT_RE.test(prev) || prev === ')' || prev === ']' || prev === '}' || prev === '.' || prev === '\'' || prev === '"'
            if (!isTranspose) {
                i += 1
                while (i < text.length && text[i] !== '\n') {
                    if (text[i] === '\'') {
                        if (text[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                continue
            }
        }
        if (ch === '%') {
            while (i < text.length && text[i] !== '\n') {
                i += 1
            }
            continue
        }
        if (ch === '(') {
            depth += 1
        } else if (ch === ')') {
            depth -= 1
            if (depth === 0) {
                return i + 1
            }
        }
        i += 1
    }
    return -1
}

export function hasEnclosingVariableBinding (
    name: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null
): boolean {
    const scopeHasVar = (fnScope: MatlabFunctionScopeInfo): boolean => (
        fnScope.variables.has(name) ||
        fnScope.globals.has(name) ||
        fnScope.inputArgs.has(name) ||
        fnScope.outputArgs.has(name) ||
        (sourceIndex != null && parsePersistentDeclarations(sourceIndex, fnScope).has(name))
    )

    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return ctx.scope.variables.has(name) || ctx.scope.globals.has(name)
    }

    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        if (scopeHasVar(scopeChain[i])) {
            return true
        }
        if (importChain[i].getOwnExactByAlias().has(name)) {
            return false
        }
    }
    return false
}

interface SuperclassDispatchSite {
    readonly methodName: string
    readonly methodRange: Range
    readonly superClassQualifiedName: string
    readonly superClassComponents: readonly NamedRange[]
    readonly cursorTarget: 'method' | 'superclass'
    readonly selectedSuperComponentIndex: number
}

/**
 * Detects explicit MATLAB superclass dispatch syntax at or immediately surrounding `position`:
 *   - `obj.method@SuperClass(...)` / `obj.method@pkg.SuperClass(...)`
 *   - `method@SuperClass(obj, ...)` / `method@pkg.SuperClass(obj, ...)`
 */
function isOffsetInCommentOrStringForDefinition (text: string, targetOffset: number): boolean {
    let i = 0
    while (i <= targetOffset && i < text.length) {
        const ch = text[i]
        if (ch === '"') {
            const end = skipDoubleQuotedString(text, i)
            if (targetOffset < end) {
                return true
            }
            i = end
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            const end = skipSingleQuotedCharVector(text, i)
            if (targetOffset < end) {
                return true
            }
            i = end
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            if (getBlockCommentMarkerOnLine(text, lineStart)?.kind === 'open') {
                const afterBlock = skipBlockCommentFromLineStart(text, lineStart)
                if (targetOffset < afterBlock) {
                    return true
                }
                i = afterBlock
                continue
            }
            const nl = text.indexOf('\n', i)
            const lineEnd = nl < 0 ? text.length : nl
            if (targetOffset < lineEnd) {
                return true
            }
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        i += 1
    }
    return false
}

export function inspectSuperclassDispatchAtPosition (
    sourceIndex: SourceIndex,
    position: Position
): SuperclassDispatchSite | null {
    const text = sourceIndex.text
    const offset = sourceIndex.positionToOffset(position)

    // Find enclosing identifier around cursor (allowing end-of-identifier cursor placement)
    let idStart = offset
    if (idStart >= text.length || !IDENT_CONT_RE.test(text[idStart])) {
        if (idStart > 0 && IDENT_CONT_RE.test(text[idStart - 1])) {
            idStart -= 1
        } else {
            return null
        }
    }
    if (isOffsetInCommentOrStringForDefinition(text, idStart)) {
        return null
    }
    while (idStart > 0 && IDENT_CONT_RE.test(text[idStart - 1])) {
        idStart -= 1
    }
    const idAtCursor = readIdentifierAt(text, idStart)
    if (idAtCursor == null) {
        return null
    }

    // Case 1: Cursor is on `method` immediately followed by `@SuperClass`
    const wsAfter = skipHorizontalWhitespaceAndContinuations(text, idAtCursor.endOffset)
    if (!wsAfter.unterminatedContinuation && text[wsAfter.offset] === '@') {
        const wsAfterAt = skipHorizontalWhitespaceAndContinuations(text, wsAfter.offset + 1)
        if (!wsAfterAt.unterminatedContinuation) {
            const superDotted = readDottedIdentifierAt(sourceIndex, wsAfterAt.offset, { mode: 'prefix' })
            if (superDotted != null) {
                return {
                    methodName: idAtCursor.name,
                    methodRange: sourceIndex.rangeFromOffsets(idStart, idAtCursor.endOffset),
                    superClassQualifiedName: superDotted.qualifiedName,
                    superClassComponents: superDotted.components,
                    cursorTarget: 'method',
                    selectedSuperComponentIndex: superDotted.components.length - 1
                }
            }
        }
    }

    // Case 2: Cursor is on `SuperClass` or a component of `pkg.SuperClass` preceded by `<method>@`
    // Walk backward across dotted chain to find the start of `pkg.SuperClass`
    let chainStart = idStart
    while (chainStart > 0) {
        let j = chainStart - 1
        while (j >= 0 && (text[j] === ' ' || text[j] === '\t')) {
            j -= 1
        }
        if (j >= 0 && text[j] === '.') {
            if (j >= 2 && text.slice(j - 2, j + 1) === '...') {
                break
            }
            let k = j - 1
            while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) {
                k -= 1
            }
            if (k >= 0 && IDENT_CONT_RE.test(text[k])) {
                let prevIdStart = k
                while (prevIdStart > 0 && IDENT_CONT_RE.test(text[prevIdStart - 1])) {
                    prevIdStart -= 1
                }
                if (IDENT_START_RE.test(text[prevIdStart])) {
                    chainStart = prevIdStart
                    continue
                }
            }
        }
        break
    }

    // Check if immediately preceded by `<methodIdent>@` (and NOT just a function handle `@fn`!)
    let atIdx = chainStart - 1
    while (atIdx >= 0 && (text[atIdx] === ' ' || text[atIdx] === '\t')) {
        atIdx -= 1
    }
    if (atIdx < 1 || text[atIdx] !== '@') {
        return null
    }
    let beforeAt = atIdx - 1
    while (beforeAt >= 0 && (text[beforeAt] === ' ' || text[beforeAt] === '\t')) {
        beforeAt -= 1
    }
    if (beforeAt < 0 || !IDENT_CONT_RE.test(text[beforeAt])) {
        return null
    }
    let methodStart = beforeAt
    while (methodStart > 0 && IDENT_CONT_RE.test(text[methodStart - 1])) {
        methodStart -= 1
    }
    const methodIdent = readIdentifierAt(text, methodStart)
    if (methodIdent == null || methodIdent.endOffset !== beforeAt + 1 || MATLAB_CONTROL_KEYWORDS.has(methodIdent.name)) {
        return null
    }

    const superDotted = readDottedIdentifierAt(sourceIndex, chainStart, { mode: 'prefix' })
    if (superDotted == null) {
        return null
    }
    const selectedSuperIdx = superDotted.components.findIndex(c => isPositionWithinRange(position, c.range))
    if (selectedSuperIdx < 0) {
        return null
    }

    return {
        methodName: methodIdent.name,
        methodRange: sourceIndex.rangeFromOffsets(methodStart, methodIdent.endOffset),
        superClassQualifiedName: superDotted.qualifiedName,
        superClassComponents: superDotted.components,
        cursorTarget: 'superclass',
        selectedSuperComponentIndex: selectedSuperIdx
    }
}
