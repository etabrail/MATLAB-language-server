// Copyright 2026 The MathWorks, Inc.

import { Location, Position, Range } from 'vscode-languageserver'
import FileInfoIndex, {
    FileIndexEntry,
    FunctionParentScope,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    PrototypeDeclarationInfo,
    ScopedNamedRange
} from '../../indexing/FileInfoIndex'
import {
    AccessAttributeValue,
    classifyMethodAttributes,
    classifyPropertyAttributes,
    getBlockCommentMarkerOnLine,
    isTransposeQuote,
    MethodBlockAttributes,
    parseClassdefAttributes,
    parseEventDeclarations,
    parseGlobalDeclarations,
    parsePersistentDeclarations,
    PropertyBlockAttributes,
    readIdentifierAt,
    recoverDottedChainAt,
    skipBalancedDelimited,
    skipBlockCommentFromLineStart,
    skipDoubleQuotedString,
    skipHorizontalWhitespaceAndContinuations,
    skipLineComment,
    skipSingleQuotedCharVector,
    SourceIndex
} from '../../indexing/MatlabSourceRecovery'
import {
    canonicalFileKey,
    isInPrivateFolder,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'
import * as FileNameUtils from '../../utils/FileNameUtils'
import { isPositionWithinRange } from '../../utils/PositionUtils'
import { areRangesEqual } from '../../utils/RangeUtils'

export const MAX_HOVER_MARKDOWN_CHARS = 4096

const ZERO_RANGE = Range.create(0, 0, 0, 0)
const COPYRIGHT_LINE_RE = /^%\s*copyright\b/i

type MultiSiteBindingKind = 'persistent_var' | 'global_var' | 'parameter' | 'local_var' | 'struct_field'

type ClassifiedTarget =
    | {
        readonly kind: 'function'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly fnScope: MatlabFunctionScopeInfo
    }
    | {
        readonly kind: 'method_prototype'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly classdefInfo: MatlabClassdefInfo
        readonly fnInfo: MatlabFunctionInfo
        readonly proto: PrototypeDeclarationInfo
    }
    | {
        readonly kind: 'classdef'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly classdefInfo: MatlabClassdefInfo
    }
    | {
        readonly kind: 'property'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly classdefInfo: MatlabClassdefInfo
        readonly prop: ScopedNamedRange
    }
    | {
        readonly kind: 'enum_member'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly classdefInfo: MatlabClassdefInfo
        readonly enumMember: ScopedNamedRange
    }
    | {
        readonly kind: 'event'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly classdefInfo: MatlabClassdefInfo
        readonly eventDecl: NamedRange
    }
    | {
        readonly kind: 'script'
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
    }
    | {
        readonly kind: MultiSiteBindingKind
        readonly entry: Readonly<FileIndexEntry>
        readonly codeInfo: MatlabCodeInfo
        readonly sourceIndex: SourceIndex
        readonly name: string
        readonly scopeLabel: string
        readonly range: Range
    }

function isHorizontalSpace (ch: string | undefined): boolean {
    return ch === ' ' || ch === '\t'
}

/**
 * Slices `str` to at most `maxUnits` UTF-16 code units without splitting a surrogate pair.
 */
export function sliceUtf16Safe (str: string, maxUnits: number): string {
    if (maxUnits <= 0) {
        return ''
    }
    if (str.length <= maxUnits) {
        return str
    }
    let cut = maxUnits
    const prevCode = str.charCodeAt(cut - 1)
    if (prevCode >= 0xD800 && prevCode <= 0xDBFF) {
        cut -= 1
    }
    const lastNewline = str.lastIndexOf('\n', cut - 1)
    if (lastNewline >= Math.floor(cut * 0.7)) {
        cut = lastNewline
    }
    return str.slice(0, cut)
}

function matchCommonMarkBacktickFence (line: string): { runLen: number, rest: string } | null {
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line
    let indent = 0
    while (indent < raw.length && raw[indent] === ' ') {
        indent += 1
    }
    // CommonMark §4.5: fenced code block delimiters allow at most 3 leading spaces
    if (indent > 3) {
        return null
    }
    const afterIndent = raw.slice(indent)
    if (!afterIndent.startsWith('```')) {
        return null
    }
    let runLen = 0
    while (runLen < afterIndent.length && afterIndent[runLen] === '`') {
        runLen += 1
    }
    return { runLen, rest: afterIndent.slice(runLen) }
}

function findUnclosedBacktickFence (markdown: string): string | null {
    let openLen: number | null = null
    for (const line of markdown.split('\n')) {
        const candidate = matchCommonMarkBacktickFence(line)
        if (candidate == null) {
            continue
        }
        if (openLen == null) {
            // CommonMark: backtick fence info strings cannot contain backticks
            if (!candidate.rest.includes('`')) {
                openLen = candidate.runLen
            }
        } else if (candidate.runLen >= openLen && candidate.rest.trim().length === 0) {
            openLen = null
        }
    }
    return openLen != null ? '`'.repeat(openLen) : null
}

/**
 * Truncates combined hover Markdown to `maxChars` UTF-16 code units, preserving valid
 * closing backtick code fences and never splitting UTF-16 surrogate pairs.
 */
export function truncateHoverMarkdown (markdown: string, maxChars = MAX_HOVER_MARKDOWN_CHARS): string {
    const existingOpen = findUnclosedBacktickFence(markdown)
    const repairOnlySuffix = existingOpen != null ? `\n${existingOpen}` : ''
    if (markdown.length + repairOnlySuffix.length <= maxChars) {
        return markdown + repairOnlySuffix
    }
    const suffixClosed = '\n\n*(truncated)*'
    let maxRun = 3
    for (const line of markdown.split('\n')) {
        const candidate = matchCommonMarkBacktickFence(line)
        if (candidate != null && candidate.runLen > maxRun) {
            maxRun = candidate.runLen
        }
    }
    const worstCaseFenceSuffix = `\n${'`'.repeat(maxRun)}${suffixClosed}`
    const budget = Math.max(0, maxChars - worstCaseFenceSuffix.length)
    const head = sliceUtf16Safe(markdown, budget).replace(/[ \t]+$/, '')
    const openAfterSlice = findUnclosedBacktickFence(head)
    const finalSuffix = openAfterSlice != null ? `\n${openAfterSlice}${suffixClosed}` : suffixClosed
    return head + finalSuffix
}

/**
 * Checks whether `codeInfo` represents a genuine MATLAB script file
 * (no `classdef`, not an `@Class` supplementary method file, and no public primary function).
 */
export function isVerifiedScriptCodeInfo (codeInfo: MatlabCodeInfo): boolean {
    if (codeInfo.globalScopeInfo.classScope != null || codeInfo.associatedClassInfo != null) {
        return false
    }
    for (const fn of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fn.isPublic || fn.isMethod) {
            return false
        }
    }
    return true
}

/**
 * Prefers concrete `@ClassName/method.m` locations over their exact matching
 * `@ClassName/ClassName.m` `method_prototype` declarations when both are present,
 * preserving all unrelated `classdef`, binding, or other-prototype locations.
 */
export function selectPreferredTargetLocations (
    locations: readonly Location[],
    fileInfoIndex?: FileInfoIndex
): readonly Location[] {
    if (locations.length <= 1 || fileInfoIndex == null) {
        return locations
    }

    const extractAtClassFolderKey = (uri: string): string | null => {
        const fsPath = tryGetNormalizedFsPath(uri) ?? FileNameUtils.getFilePathFromUri(uri)
        const parts = fsPath.split(/[\\/]/).filter(p => p.length > 0)
        if (parts.length < 2) {
            return null
        }
        const parentName = parts[parts.length - 2]
        if (parentName.startsWith('@') && parentName.length > 1) {
            return canonicalFileKey(parts.slice(0, -1).join('/'))
        }
        return null
    }

    const rangeKey = (r: Range): string => `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`

    const classifieds = locations.map(loc => classifyExactLocationInEntry(loc, fileInfoIndex))
    const exactLinkedPrototypeKeys = new Set<string>()
    const folderMethodKeys = new Set<string>()

    for (let idx = 0; idx < locations.length; idx++) {
        const cls = classifieds[idx]
        if (cls?.kind !== 'function') {
            continue
        }
        const methodName = cls.fnScope.declarationNameId.name
        const linkedProto = cls.fnScope.functionInfo.prototypeDeclaration
        if (linkedProto != null) {
            exactLinkedPrototypeKeys.add(
                `${canonicalFileKey(linkedProto.uri)}|${rangeKey(linkedProto.declarationNameId.range)}|${methodName}`
            )
        }
        const folderKey = extractAtClassFolderKey(locations[idx].uri)
        const stem = getFileStem(locations[idx].uri)
        const isPrimaryClassFolderMethod =
            !(cls.fnScope.parentScope instanceof MatlabFunctionScopeInfo) &&
            (cls.fnScope.functionInfo.isPublic || cls.fnScope.functionInfo.isMethod)
        if (folderKey != null && stem === methodName && isPrimaryClassFolderMethod) {
            folderMethodKeys.add(`${folderKey}|${methodName}`)
        }
    }

    if (exactLinkedPrototypeKeys.size === 0 && folderMethodKeys.size === 0) {
        return locations
    }

    const filtered: Location[] = []
    for (let idx = 0; idx < locations.length; idx++) {
        const cls = classifieds[idx]
        if (cls?.kind === 'method_prototype') {
            const protoName = cls.proto.declarationNameId.name
            const exactKey = `${cls.entry.canonicalKey}|${rangeKey(cls.proto.declarationNameId.range)}|${protoName}`
            const folderKey = extractAtClassFolderKey(locations[idx].uri)
            const folderMethodKey = folderKey != null ? `${folderKey}|${protoName}` : ''
            if (exactLinkedPrototypeKeys.has(exactKey) || (folderMethodKey.length > 0 && folderMethodKeys.has(folderMethodKey))) {
                continue
            }
        }
        filtered.push(locations[idx])
    }

    return filtered.length > 0 ? filtered : locations
}

function getFileStem (uri: string): string {
    const fsPath = tryGetNormalizedFsPath(uri) ?? FileNameUtils.getFilePathFromUri(uri)
    const lastSeg = fsPath.split(/[\\/]/).pop() ?? fsPath
    return lastSeg.replace(/\.m$/i, '')
}

function isFileInPrivateFolder (uri: string): boolean {
    const fsPath = tryGetNormalizedFsPath(uri)
    return fsPath != null ? isInPrivateFolder(fsPath) : false
}

function formatAccessAttribute (access: AccessAttributeValue): string | null {
    if (access === 'public' || access === 'unknown') {
        return null
    }
    if (access === 'private') {
        return 'Access = private'
    }
    if (access === 'protected') {
        return 'Access = protected'
    }
    if (typeof access === 'object' && access.kind === 'access_list') {
        if (access.allowedClasses.length === 0) {
            return 'Access = private'
        }
        const listStr = access.allowedClasses.map((c: string) => `?${c}`).join(', ')
        return access.allowedClasses.length === 1 ? `Access = ${listStr}` : `Access = {${listStr}}`
    }
    return null
}

function formatMethodAttributesBadge (attrs: MethodBlockAttributes | null, isStaticFallback: boolean): string {
    const tags: string[] = []
    if (attrs != null) {
        if (attrs.isStatic === true || isStaticFallback) {
            tags.push('Static')
        }
        if (attrs.isAbstract === true) {
            tags.push('Abstract')
        }
        if (attrs.isSealed === true) {
            tags.push('Sealed')
        }
        if (attrs.isTest === true) {
            tags.push('Test')
        }
        if (attrs.isTestClassSetup === true) {
            tags.push('TestClassSetup')
        }
        if (attrs.isTestMethodSetup === true) {
            tags.push('TestMethodSetup')
        }
        if (attrs.isTestClassTeardown === true) {
            tags.push('TestClassTeardown')
        }
        if (attrs.isTestMethodTeardown === true) {
            tags.push('TestMethodTeardown')
        }
        const acc = formatAccessAttribute(attrs.accessLevel)
        if (acc != null) {
            tags.push(acc)
        }
    } else if (isStaticFallback) {
        tags.push('Static')
    }
    return tags.length > 0 ? `(${tags.join(', ')})` : ''
}

function formatPropertyAttributesBadge (attrs: PropertyBlockAttributes): string {
    const tags: string[] = []
    if (attrs.isConstant === true) {
        tags.push('Constant')
    }
    if (attrs.isAbstract === true) {
        tags.push('Abstract')
    }
    if (attrs.isTestParameter === true) {
        tags.push('TestParameter')
    }
    if (attrs.isClassSetupParameter === true) {
        tags.push('ClassSetupParameter')
    }
    if (attrs.isMethodSetupParameter === true) {
        tags.push('MethodSetupParameter')
    }
    const getAcc = formatAccessAttribute(attrs.getAccess)
    const setAcc = formatAccessAttribute(attrs.setAccess)
    if (getAcc != null && getAcc === setAcc) {
        tags.push(getAcc)
    } else {
        if (getAcc != null) {
            tags.push(getAcc.replace(/^Access/, 'GetAccess'))
        }
        if (setAcc != null) {
            tags.push(setAcc.replace(/^Access/, 'SetAccess'))
        }
    }
    return tags.length > 0 ? `(${tags.join(', ')})` : ''
}

function parseEventBlockAttributesBadge (
    sourceIndex: SourceIndex,
    classdefInfo: MatlabClassdefInfo,
    eventPos: Position
): string {
    const text = sourceIndex.text
    for (const block of classdefInfo.eventsBlocks) {
        if (!isPositionWithinRange(eventPos, block.range)) {
            continue
        }
        const blockStart = sourceIndex.positionToOffset(block.range.start)
        const kw = readIdentifierAt(text, blockStart)
        if (kw == null || kw.name !== 'events') {
            continue
        }
        const ws = skipHorizontalWhitespaceAndContinuations(text, kw.endOffset)
        if (ws.unterminatedContinuation || text[ws.offset] !== '(') {
            return ''
        }
        const afterParen = skipBalancedDelimited(text, ws.offset)
        if (afterParen < 0) {
            return ''
        }
        const normalized = normalizeMatlabCodeFragment(text.slice(ws.offset, afterParen))
        return normalized.length > 2 ? normalized : ''
    }
    return ''
}

/**
 * Strips comments and collapses `...` line continuations + whitespace in a validated
 * MATLAB header/declaration code fragment while preserving string/char literals intact.
 */
function normalizeMatlabCodeFragment (raw: string): string {
    let out = ''
    let i = 0
    let pendingSpace = false

    const appendTokenChar = (ch: string): void => {
        if (pendingSpace && out.length > 0) {
            const prev = out[out.length - 1]
            const noSpaceBefore = ch === ')' || ch === ']' || ch === '}' || ch === ',' || ch === ';' || ch === '.'
            const noSpaceAfter = prev === '(' || prev === '[' || prev === '{' || prev === '.' || prev === '@' || prev === '?'
            if (!noSpaceBefore && !noSpaceAfter) {
                out += ' '
            }
        }
        pendingSpace = false
        out += ch
    }

    while (i < raw.length) {
        const ch = raw[i]
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            pendingSpace = true
            i += 1
            continue
        }
        if (raw.startsWith('...', i)) {
            i = skipLineComment(raw, i + 3)
            if (i < raw.length && raw[i] === '\n') {
                i += 1
            }
            pendingSpace = true
            continue
        }
        if (ch === '%') {
            const lineStart = raw.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(raw, lineStart)
            if (marker?.kind === 'open') {
                i = skipBlockCommentFromLineStart(raw, lineStart)
            } else {
                i = skipLineComment(raw, i)
            }
            pendingSpace = true
            continue
        }
        if (ch === '"') {
            const end = skipDoubleQuotedString(raw, i)
            if (pendingSpace && out.length > 0) {
                const prev = out[out.length - 1]
                if (prev !== '(' && prev !== '[' && prev !== '{') {
                    out += ' '
                }
            }
            pendingSpace = false
            out += raw.slice(i, end)
            i = end
            continue
        }
        if (ch === '\'' && !isTransposeQuote(raw, i)) {
            const end = skipSingleQuotedCharVector(raw, i)
            if (pendingSpace && out.length > 0) {
                const prev = out[out.length - 1]
                if (prev !== '(' && prev !== '[' && prev !== '{') {
                    out += ' '
                }
            }
            pendingSpace = false
            out += raw.slice(i, end)
            i = end
            continue
        }
        appendTokenChar(ch)
        i += 1
    }

    return out.trim()
}

/**
 * Scans a MATLAB `function` declaration header starting at `fnScope.range.start`,
 * validating balanced output `[...]` and input `(...)` delimiters.
 * Returns `{ headerText, headerEndLine }` or `null` if malformed/unbalanced.
 */
function extractFunctionHeader (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): { headerText: string, headerEndOffset: number, headerEndLine: number } | null {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(fnScope.range.start)
    const scopeEndOffset = sourceIndex.positionToOffset(fnScope.range.end)
    const nameStartOffset = sourceIndex.positionToOffset(fnScope.declarationNameId.range.start)
    const nameEndOffset = sourceIndex.positionToOffset(fnScope.declarationNameId.range.end)

    if (startOffset < 0 || nameStartOffset < startOffset || nameEndOffset > scopeEndOffset) {
        return null
    }

    const kw = readIdentifierAt(text, startOffset)
    if (kw == null || kw.name !== 'function') {
        return null
    }

    // Verify any `[...]` output list between `function` and `nameStartOffset` is balanced
    let preIdx = kw.endOffset
    while (preIdx < nameStartOffset) {
        const ch = text[preIdx]
        if (ch === '[') {
            const closeBracket = skipBalancedDelimited(text, preIdx)
            if (closeBracket < 0 || closeBracket > nameStartOffset) {
                return null
            }
            preIdx = closeBracket
            continue
        }
        if (ch === '(' || ch === '{' || ch === ']' || ch === ')' || ch === '}') {
            return null
        }
        if (ch === '"') {
            preIdx = skipDoubleQuotedString(text, preIdx)
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, preIdx)) {
            preIdx = skipSingleQuotedCharVector(text, preIdx)
            continue
        }
        if (text.startsWith('...', preIdx)) {
            const ws = skipHorizontalWhitespaceAndContinuations(text, preIdx)
            if (ws.unterminatedContinuation) {
                return null
            }
            preIdx = ws.offset
            continue
        }
        if (ch === '%') {
            return null
        }
        preIdx += 1
    }

    // Check optional `(...)` input parameter list immediately after declarationNameId
    const wsAfterName = skipHorizontalWhitespaceAndContinuations(text, nameEndOffset)
    if (wsAfterName.unterminatedContinuation) {
        return null
    }
    let headerEndOffset = nameEndOffset
    if (wsAfterName.offset < scopeEndOffset && text[wsAfterName.offset] === '(') {
        const afterParen = skipBalancedDelimited(text, wsAfterName.offset)
        if (afterParen < 0 || afterParen > scopeEndOffset) {
            return null
        }
        headerEndOffset = afterParen
    } else if (wsAfterName.offset < scopeEndOffset) {
        const nextCh = text[wsAfterName.offset]
        if (nextCh === ')' || nextCh === '[' || nextCh === ']') {
            return null
        }
    }

    const rawHeader = text.slice(startOffset, headerEndOffset)
    const headerText = normalizeMatlabCodeFragment(rawHeader)
    if (!headerText.startsWith('function ')) {
        return null
    }

    const headerEndPos = sourceIndex.offsetToPosition(headerEndOffset)
    return {
        headerText,
        headerEndOffset,
        headerEndLine: headerEndPos.line
    }
}

/**
 * Extracts a prototype declaration header inside `methods (Abstract)` or `@Class/Class.m`.
 */
function extractPrototypeHeader (
    sourceIndex: SourceIndex,
    proto: PrototypeDeclarationInfo
): { headerText: string, headerEndLine: number } | null {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(proto.range.start)
    const endOffset = sourceIndex.positionToOffset(proto.range.end)
    if (startOffset < 0 || endOffset <= startOffset || endOffset > text.length) {
        return null
    }
    const rawProto = text.slice(startOffset, endOffset)
    const normalized = normalizeMatlabCodeFragment(rawProto).replace(/;$/, '').trim()
    if (normalized.length === 0) {
        return null
    }
    return {
        headerText: normalized.startsWith('function ') ? normalized : `function ${normalized}`,
        headerEndLine: proto.range.end.line
    }
}

/**
 * Extracts a `classdef` header line/span (`classdef (Attrs) Name < Base1 & Base2`).
 */
function extractClassdefHeader (
    sourceIndex: SourceIndex,
    classdefInfo: MatlabClassdefInfo,
    packageName: string
): { headerText: string, headerEndLine: number } | null {
    const text = sourceIndex.text
    const startOffset = sourceIndex.positionToOffset(classdefInfo.range.start)
    const scopeEndOffset = sourceIndex.positionToOffset(classdefInfo.range.end)
    const nameEndOffset = sourceIndex.positionToOffset(classdefInfo.declarationNameId.range.end)
    if (startOffset < 0 || nameEndOffset > scopeEndOffset) {
        return null
    }

    let cursor = nameEndOffset
    let headerEndOffset = nameEndOffset
    if (classdefInfo.baseClasses.length > 0) {
        const lastBase = classdefInfo.baseClasses[classdefInfo.baseClasses.length - 1]
        const lastBaseEnd = sourceIndex.positionToOffset(lastBase.range.end)
        if (lastBaseEnd >= cursor && lastBaseEnd <= scopeEndOffset) {
            cursor = lastBaseEnd
            headerEndOffset = lastBaseEnd
        }
    } else {
        // Check if `<` superclass clause exists even if baseClasses wasn't populated
        const ws = skipHorizontalWhitespaceAndContinuations(text, cursor)
        if (!ws.unterminatedContinuation && text[ws.offset] === '<') {
            let scan = ws.offset + 1
            while (scan < scopeEndOffset) {
                const ch = text[scan]
                if (ch === '\n' || ch === ';' || ch === '%') {
                    break
                }
                if (text.startsWith('...', scan)) {
                    const cont = skipHorizontalWhitespaceAndContinuations(text, scan)
                    if (cont.unterminatedContinuation) {
                        return null
                    }
                    scan = cont.offset
                    continue
                }
                scan += 1
            }
            headerEndOffset = scan
        }
    }

    const nameStartOffset = sourceIndex.positionToOffset(classdefInfo.declarationNameId.range.start)
    let rawHeaderSlice: string
    if (
        packageName.length > 0 &&
        nameStartOffset >= startOffset &&
        nameEndOffset <= headerEndOffset &&
        text.slice(nameStartOffset, nameEndOffset) === classdefInfo.declarationNameId.name
    ) {
        rawHeaderSlice =
            text.slice(startOffset, nameStartOffset) +
            `${packageName}.${classdefInfo.declarationNameId.name}` +
            text.slice(nameEndOffset, headerEndOffset)
    } else {
        rawHeaderSlice = text.slice(startOffset, headerEndOffset)
    }

    const headerText = normalizeMatlabCodeFragment(rawHeaderSlice)
    if (!headerText.startsWith('classdef ')) {
        return null
    }

    return {
        headerText,
        headerEndLine: sourceIndex.offsetToPosition(headerEndOffset).line
    }
}

function unindentCommentLines (lines: readonly string[]): string {
    const nonEmpty = lines.filter(l => l.trim().length > 0)
    if (nonEmpty.length === 0) {
        return ''
    }
    let minIndent = Infinity
    for (const line of nonEmpty) {
        let indent = 0
        while (indent < line.length && line[indent] === ' ') {
            indent += 1
        }
        if (indent < minIndent) {
            minIndent = indent
        }
    }
    const stripCount = Number.isFinite(minIndent) ? Math.min(minIndent, 4) : 0
    return lines
        .map(l => (l.length >= stripCount ? l.slice(stripCount) : l.trimStart()).replace(/[ \t]+$/, ''))
        .join('\n')
        .trim()
}

function getLineSpan (sourceIndex: SourceIndex, line: number): { start: number, end: number, rawLine: string } | null {
    if (line < 0 || line >= sourceIndex.lineStarts.length) {
        return null
    }
    const start = sourceIndex.lineStarts[line]
    const end = line + 1 < sourceIndex.lineStarts.length
        ? sourceIndex.lineStarts[line + 1] - 1
        : sourceIndex.text.length
    return { start, end, rawLine: sourceIndex.text.slice(start, end) }
}

function stripSingleCommentLine (trimmed: string): string {
    const withoutPercent = trimmed.slice(1)
    if (withoutPercent.startsWith(' ')) {
        return withoutPercent.slice(1)
    }
    return withoutPercent
}

/**
 * Extracts a contiguous MATLAB `%` / `%{ ... %}` help block starting immediately on `startLine`
 * (never skipping an initial blank line!).
 *
 * Stops at the first blank line, `%%` section header, executable statement, or `% Copyright` line.
 * Treats `%{ ... %}` block comments as a single atomic unit (preserving internal blank lines or `%%`).
 */
export function extractPostHeaderHelpBlock (
    sourceIndex: SourceIndex,
    startLine: number,
    maxLineInclusive: number
): string | null {
    const text = sourceIndex.text
    const totalLines = Math.min(maxLineInclusive, sourceIndex.lineStarts.length - 1)
    const collected: string[] = []
    let line = startLine

    while (line <= totalLines) {
        const span = getLineSpan(sourceIndex, line)
        if (span == null) {
            break
        }
        const trimmed = span.rawLine.trim()
        if (trimmed.length === 0) {
            // Never skip a blank line! Blank line immediately terminates help extraction.
            break
        }

        const blockMarker = getBlockCommentMarkerOnLine(text, span.start)
        if (blockMarker?.kind === 'open') {
            const afterBlockOffset = skipBlockCommentFromLineStart(text, span.start)
            const endPos = sourceIndex.offsetToPosition(Math.max(span.start, afterBlockOffset - 1))
            const closeLine = endPos.line
            for (let bLine = line + 1; bLine < closeLine; bLine++) {
                const inner = getLineSpan(sourceIndex, bLine)
                if (inner != null) {
                    if (getBlockCommentMarkerOnLine(text, inner.start) != null) {
                        continue
                    }
                    if (COPYRIGHT_LINE_RE.test(`% ${inner.rawLine.trim()}`)) {
                        return collected.length > 0 ? unindentCommentLines(collected) : null
                    }
                    collected.push(inner.rawLine)
                }
            }
            line = closeLine + 1
            continue
        }

        if (!trimmed.startsWith('%') || trimmed.startsWith('%%')) {
            break
        }
        if (COPYRIGHT_LINE_RE.test(trimmed)) {
            break
        }

        collected.push(stripSingleCommentLine(trimmed))
        line += 1
    }

    const formatted = unindentCommentLines(collected)
    return formatted.length > 0 ? formatted : null
}

/**
 * Extracts a contiguous MATLAB `%` / `%{ ... %}` comment block immediately preceding `declStartLine`
 * (walking upward across contiguous comments—including `% Copyright` lines—without crossing blank lines,
 * `%%` section headers, or executable lines, then extracting forward in source order so `% Copyright`
 * terminates extraction and drops subsequent license prose).
 */
export function extractPreDeclarationHelpBlock (
    sourceIndex: SourceIndex,
    declStartLine: number,
    minLineInclusive = 0
): string | null {
    const text = sourceIndex.text
    if (declStartLine <= minLineInclusive) {
        return null
    }

    // Pre-compute any `%{ ... %}` block comment line intervals in [minLineInclusive, declStartLine - 1]
    const blockByCloseLine = new Map<number, { openLine: number, closeLine: number }>()
    let scanLine = minLineInclusive
    while (scanLine < declStartLine) {
        const sp = getLineSpan(sourceIndex, scanLine)
        if (sp == null) {
            break
        }
        const marker = getBlockCommentMarkerOnLine(text, sp.start)
        if (marker?.kind === 'open') {
            const afterOffset = skipBlockCommentFromLineStart(text, sp.start)
            const closeLine = sourceIndex.offsetToPosition(Math.max(sp.start, afterOffset - 1)).line
            if (closeLine < declStartLine) {
                blockByCloseLine.set(closeLine, { openLine: scanLine, closeLine })
            }
            scanLine = closeLine + 1
            continue
        }
        scanLine += 1
    }

    let contiguousStartLine = declStartLine
    let line = declStartLine - 1
    while (line >= minLineInclusive) {
        const block = blockByCloseLine.get(line)
        if (block != null) {
            contiguousStartLine = block.openLine
            line = block.openLine - 1
            continue
        }

        const span = getLineSpan(sourceIndex, line)
        if (span == null) {
            break
        }
        const trimmed = span.rawLine.trim()
        if (trimmed.length === 0 || !trimmed.startsWith('%') || trimmed.startsWith('%%')) {
            break
        }
        if (getBlockCommentMarkerOnLine(text, span.start) != null) {
            break
        }
        contiguousStartLine = line
        line -= 1
    }

    if (contiguousStartLine >= declStartLine) {
        return null
    }
    return extractPostHeaderHelpBlock(sourceIndex, contiguousStartLine, declStartLine - 1)
}

/**
 * Formats R2024a+ `arguments` blocks owned by `fnScope` directly from `SourceIndex`,
 * preserving block attributes `(Input)`, `(Output)`, `(Repeating)` and full parameter
 * dimensions, classes, validators, and default values.
 */
function extractArgumentsBlocksDisplay (
    sourceIndex: SourceIndex,
    fnScope: MatlabFunctionScopeInfo
): string | null {
    if (fnScope.argumentsBlocks.length === 0) {
        return null
    }
    const blocks: string[] = []
    for (const blockRange of fnScope.argumentsBlocks) {
        const startOffset = sourceIndex.positionToOffset(blockRange.start)
        const endOffset = sourceIndex.positionToOffset(blockRange.end)
        if (startOffset < 0 || endOffset <= startOffset || endOffset > sourceIndex.text.length) {
            continue
        }
        const raw = sourceIndex.text.slice(startOffset, endOffset)
        const rawLines = raw.split('\n')
        const cleanedLines: string[] = []
        for (const rawLine of rawLines) {
            const trimmedRight = rawLine.replace(/[ \t\r]+$/, '')
            if (trimmedRight.trim().length > 0) {
                cleanedLines.push(trimmedRight)
            }
        }
        const unindented = unindentCommentLines(cleanedLines)
        if (unindented.length > 0) {
            blocks.push(unindented)
        }
    }
    return blocks.length > 0 ? blocks.join('\n') : null
}

/**
 * Extracts an isolated single-statement member declaration (property, enum member, or event)
 * and any trailing `%` doc comment on its declaration line, failing closed (`null` statement)
 * if multiple statements share the line or continuations are unterminated.
 */
function extractSingleMemberDeclarationStatement (
    sourceIndex: SourceIndex,
    memberRange: Range,
    enclosingBlockRange?: Range
): { declarationCode: string, inlineDoc: string | null } | null {
    const text = sourceIndex.text
    const lineSpan = getLineSpan(sourceIndex, memberRange.start.line)
    if (lineSpan == null) {
        return null
    }

    const memberStartOffset = sourceIndex.positionToOffset(memberRange.start)
    // Ensure nothing executable precedes the member identifier on its starting line
    const prefix = text.slice(lineSpan.start, memberStartOffset)
    if (prefix.trim().length > 0) {
        return null
    }

    const maxOffset = enclosingBlockRange != null
        ? Math.min(text.length, sourceIndex.positionToOffset(enclosingBlockRange.end))
        : text.length

    let i = memberStartOffset
    let stmtEndOffset = memberStartOffset
    let inlineDoc: string | null = null

    while (i < maxOffset) {
        const ch = text[i]
        if (ch === '(' || ch === '{' || ch === '[') {
            const afterDelim = skipBalancedDelimited(text, i)
            if (afterDelim < 0 || afterDelim > maxOffset) {
                return null
            }
            i = afterDelim
            stmtEndOffset = i
            continue
        }
        if (ch === ')' || ch === '}' || ch === ']') {
            return null
        }
        if (ch === '"') {
            i = skipDoubleQuotedString(text, i)
            stmtEndOffset = i
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = skipSingleQuotedCharVector(text, i)
            stmtEndOffset = i
            continue
        }
        if (text.startsWith('...', i)) {
            const contEnd = skipLineComment(text, i + 3)
            if (contEnd >= maxOffset || text[contEnd] !== '\n') {
                return null
            }
            i = contEnd + 1
            continue
        }
        if (ch === ';') {
            stmtEndOffset = i
            // Ensure no second executable statement follows `;` on the same line
            let afterSemi = i + 1
            while (afterSemi < maxOffset && isHorizontalSpace(text[afterSemi])) {
                afterSemi += 1
            }
            if (afterSemi < maxOffset && text[afterSemi] === '%') {
                const lineEnd = skipLineComment(text, afterSemi)
                const commentBody = stripSingleCommentLine(text.slice(afterSemi, lineEnd).trim()).trim()
                if (commentBody.length > 0 && !COPYRIGHT_LINE_RE.test(`% ${commentBody}`)) {
                    inlineDoc = commentBody
                }
            } else if (afterSemi < maxOffset && text[afterSemi] !== '\n' && text[afterSemi] !== '\r') {
                // Multi-statement line (`PropA = 1; PropB = 2`) -> fail closed to bare identifier
                return { declarationCode: sourceIndex.sliceRange(memberRange), inlineDoc: null }
            }
            break
        }
        if (ch === ',') {
            // Multi-declaration comma line (`EventA, EventB`) -> fail closed to bare identifier
            return { declarationCode: sourceIndex.sliceRange(memberRange), inlineDoc: null }
        }
        if (ch === '%') {
            const lineEnd = skipLineComment(text, i)
            const commentBody = stripSingleCommentLine(text.slice(i, lineEnd).trim()).trim()
            if (commentBody.length > 0 && !COPYRIGHT_LINE_RE.test(`% ${commentBody}`)) {
                inlineDoc = commentBody
            }
            break
        }
        if (ch === '\n' || ch === '\r') {
            break
        }
        i += 1
        stmtEndOffset = i
    }

    const normalized = normalizeMatlabCodeFragment(text.slice(memberStartOffset, stmtEndOffset))
    if (normalized.length === 0) {
        return null
    }
    return { declarationCode: normalized, inlineDoc }
}

function describeFunctionQualification (
    fnScope: MatlabFunctionScopeInfo,
    codeInfo: MatlabCodeInfo
): { roleLabel: string, qualifiedDisplayName: string | null, ownerClassdef: MatlabClassdefInfo | null } {
    const fnName = fnScope.declarationNameId.name
    const pkgPrefix = codeInfo.package.length > 0 ? `${codeInfo.package}.` : ''
    const inPrivate = isFileInPrivateFolder(codeInfo.uri)

    // 1. Nested function inside an enclosing function/method
    if (fnScope.parentScope instanceof MatlabFunctionScopeInfo) {
        const chain: string[] = []
        let cur: FunctionParentScope | undefined = fnScope.parentScope
        while (cur instanceof MatlabFunctionScopeInfo) {
            chain.unshift(cur.declarationNameId.name)
            cur = cur.parentScope
        }
        return {
            roleLabel: `nested function in ${chain.join('/')}`,
            qualifiedDisplayName: null,
            ownerClassdef: cur instanceof MatlabClassdefInfo ? cur : null
        }
    }

    // 2. Inline class method (`parentScope` is `MatlabClassdefInfo`)
    if (fnScope.parentScope instanceof MatlabClassdefInfo) {
        const classdef = fnScope.parentScope
        const className = classdef.declarationNameId.name
        const ownerPkg = classdef.parentScope.codeInfo.package
        const qualClass = ownerPkg.length > 0 ? `${ownerPkg}.${className}` : className
        const role = fnScope.functionInfo.isConstructor
            ? 'constructor'
            : (fnScope.functionInfo.isStaticMethod ? 'static method' : 'method')
        return {
            roleLabel: `${role} of ${qualClass}`,
            qualifiedDisplayName: fnScope.functionInfo.isConstructor ? qualClass : `${qualClass}.${fnName}`,
            ownerClassdef: classdef
        }
    }

    // 3. External `@Class/method.m` method (`fnScope.functionInfo.isMethod` or `codeInfo.associatedClassInfo != null`)
    const assocClass: MatlabClassInfo | undefined = codeInfo.associatedClassInfo
    if (assocClass != null && (fnScope.functionInfo.isMethod || fnScope.functionInfo.isPublic)) {
        const ownerClassdef = assocClass.classdefInfo ?? null
        const className = ownerClassdef?.declarationNameId.name ??
            (codeInfo.classDefFolder != null ? getFileStem(codeInfo.classDefFolder).replace(/^@/, '') : '')
        const ownerPkg = ownerClassdef?.parentScope.codeInfo.package ?? codeInfo.package
        const qualClass = ownerPkg.length > 0 && className.length > 0
            ? `${ownerPkg}.${className}`
            : className
        const role = fnScope.functionInfo.isConstructor
            ? 'constructor'
            : (fnScope.functionInfo.isStaticMethod ? 'static method' : 'method')
        return {
            roleLabel: qualClass.length > 0 ? `${role} of ${qualClass}` : role,
            qualifiedDisplayName: qualClass.length > 0
                ? (fnScope.functionInfo.isConstructor ? qualClass : `${qualClass}.${fnName}`)
                : null,
            ownerClassdef
        }
    }

    // 4. Top-level function in a `.m` file: distinguish primary public function vs private helper vs file-local helper
    if (!fnScope.functionInfo.isPublic) {
        const fileName = `${getFileStem(codeInfo.uri)}.m`
        return {
            roleLabel: `local function in ${fileName}`,
            qualifiedDisplayName: null,
            ownerClassdef: null
        }
    }

    if (inPrivate) {
        return {
            roleLabel: 'private function',
            qualifiedDisplayName: fnName,
            ownerClassdef: null
        }
    }

    return {
        roleLabel: codeInfo.package.length > 0 ? 'package function' : 'function',
        qualifiedDisplayName: `${pkgPrefix}${fnName}`,
        ownerClassdef: null
    }
}

function findPrototypeHelpFallback (
    fnScope: MatlabFunctionScopeInfo,
    ownerClassdef: MatlabClassdefInfo | null,
    fileInfoIndex: FileInfoIndex
): { helpText: string | null, methodAttrs: MethodBlockAttributes | null } {
    if (ownerClassdef == null) {
        return { helpText: null, methodAttrs: null }
    }
    const classUri = ownerClassdef.parentScope.codeInfo.uri
    const classEntry = fileInfoIndex.getEntry(classUri)
    if (classEntry == null || classEntry.status !== 'ok' || classEntry.normalizedSourceText == null) {
        return { helpText: null, methodAttrs: null }
    }
    const proto = fnScope.functionInfo.prototypeDeclaration
    if (proto == null || canonicalFileKey(proto.uri) !== classEntry.canonicalKey) {
        return { helpText: null, methodAttrs: null }
    }
    const classSourceIndex = SourceIndex.forNormalizedText(classEntry, classEntry.normalizedSourceText)
    const methodAttrs = classifyMethodAttributes(classSourceIndex, ownerClassdef, proto.declarationNameId.range.start)
    const preHelp = extractPreDeclarationHelpBlock(
        classSourceIndex,
        proto.range.start.line,
        ownerClassdef.range.start.line + 1
    )
    const postHelp = extractPostHeaderHelpBlock(
        classSourceIndex,
        proto.range.end.line + 1,
        ownerClassdef.range.end.line - 1
    )
    return {
        helpText: preHelp ?? postHelp,
        methodAttrs
    }
}

function findMatchingFunctionScopeRecursive (
    container: MatlabGlobalScopeInfo | MatlabClassInfo | MatlabFunctionScopeInfo,
    targetRange: Range,
    restrictToClassdef?: MatlabClassdefInfo
): MatlabFunctionScopeInfo | null {
    for (const fnInfo of container.functionScopes.values()) {
        const fnScope = fnInfo.functionScopeInfo
        if (fnScope == null) {
            continue
        }
        if (restrictToClassdef != null && fnScope.parentScope !== restrictToClassdef) {
            continue
        }
        if (areRangesEqual(fnScope.declarationNameId.range, targetRange)) {
            return fnScope
        }
        const nestedHit = findMatchingFunctionScopeRecursive(fnScope, targetRange)
        if (nestedHit != null) {
            return nestedHit
        }
    }
    return null
}

function findInnermostEnclosingScope (
    codeInfo: MatlabCodeInfo,
    pos: Position
): { scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo, label: string } {
    let bestFn: MatlabFunctionScopeInfo | null = null

    const visitFn = (fnScope: MatlabFunctionScopeInfo): void => {
        if (isPositionWithinRange(pos, fnScope.range)) {
            bestFn = fnScope
            for (const child of fnScope.functionScopes.values()) {
                if (child.functionScopeInfo != null) {
                    visitFn(child.functionScopeInfo)
                }
            }
        }
    }

    const classScope = codeInfo.globalScopeInfo.classScope
    const classdef = classScope?.classdefInfo
    if (classScope != null && classdef != null) {
        for (const fnInfo of classScope.functionScopes.values()) {
            if (fnInfo.functionScopeInfo != null && fnInfo.functionScopeInfo.parentScope === classdef) {
                visitFn(fnInfo.functionScopeInfo)
            }
        }
    }
    for (const fnInfo of codeInfo.globalScopeInfo.functionScopes.values()) {
        if (fnInfo.functionScopeInfo != null) {
            visitFn(fnInfo.functionScopeInfo)
        }
    }

    if (bestFn != null) {
        return {
            scope: bestFn,
            label: (bestFn as MatlabFunctionScopeInfo).declarationNameId.name
        }
    }
    return {
        scope: codeInfo.globalScopeInfo,
        label: `${getFileStem(codeInfo.uri)}.m`
    }
}

function classifyExactLocationInEntry (
    loc: Location,
    fileInfoIndex: FileInfoIndex
): ClassifiedTarget | null {
    const entry = fileInfoIndex.getEntry(loc.uri)
    if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
        return null
    }
    const codeInfo = entry.codeInfo
    const sourceIndex = SourceIndex.forNormalizedText(entry, entry.normalizedSourceText)
    const range = loc.range

    // 1. Classdef & class members
    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo
    if (classScope != null && classdefInfo != null) {
        if (areRangesEqual(classdefInfo.declarationNameId.range, range)) {
            return { kind: 'classdef', entry, codeInfo, sourceIndex, classdefInfo }
        }
        for (const prop of classScope.properties.values()) {
            if (areRangesEqual(prop.range, range)) {
                return { kind: 'property', entry, codeInfo, sourceIndex, classdefInfo, prop }
            }
        }
        for (const enumMember of classScope.enumerations.values()) {
            if (areRangesEqual(enumMember.range, range)) {
                return { kind: 'enum_member', entry, codeInfo, sourceIndex, classdefInfo, enumMember }
            }
        }
        if (classdefInfo.eventsBlocks.length > 0) {
            const events = parseEventDeclarations(sourceIndex, classdefInfo)
            for (const eventDecl of events) {
                if (areRangesEqual(eventDecl.range, range)) {
                    return { kind: 'event', entry, codeInfo, sourceIndex, classdefInfo, eventDecl }
                }
            }
        }
        for (const fnInfo of classScope.functionScopes.values()) {
            const proto = fnInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === entry.canonicalKey &&
                areRangesEqual(proto.declarationNameId.range, range)
            ) {
                return { kind: 'method_prototype', entry, codeInfo, sourceIndex, classdefInfo, fnInfo, proto }
            }
        }
        const matchedMethod = findMatchingFunctionScopeRecursive(classScope, range, classdefInfo)
        if (matchedMethod != null) {
            return { kind: 'function', entry, codeInfo, sourceIndex, fnScope: matchedMethod }
        }
    }

    // 2. Top-level, @Class external method, file-local, and nested functions
    const matchedFn = findMatchingFunctionScopeRecursive(codeInfo.globalScopeInfo, range)
    if (matchedFn != null) {
        return { kind: 'function', entry, codeInfo, sourceIndex, fnScope: matchedFn }
    }

    // 3. Canonical script sentinel `(0, 0)-(0, 0)` ONLY when target CodeInfo is a verified script
    if (areRangesEqual(range, ZERO_RANGE) && isVerifiedScriptCodeInfo(codeInfo)) {
        return { kind: 'script', entry, codeInfo, sourceIndex }
    }

    // 4. Persistent, global, parameter, local variable, or struct-field write in enclosing scope
    const enclosing = findInnermostEnclosingScope(codeInfo, range.start)
    if (enclosing.scope instanceof MatlabFunctionScopeInfo) {
        const persistents = parsePersistentDeclarations(sourceIndex, enclosing.scope)
        for (const [pName, pRanges] of persistents.entries()) {
            if (pRanges.some(r => areRangesEqual(r, range))) {
                return {
                    kind: 'persistent_var',
                    entry,
                    codeInfo,
                    sourceIndex,
                    name: pName,
                    scopeLabel: enclosing.label,
                    range
                }
            }
        }
    }

    const globals = parseGlobalDeclarations(sourceIndex, enclosing.scope)
    for (const [gName, gRanges] of globals.entries()) {
        if (gRanges.some(r => areRangesEqual(r, range))) {
            return {
                kind: 'global_var',
                entry,
                codeInfo,
                sourceIndex,
                name: gName,
                scopeLabel: enclosing.label,
                range
            }
        }
    }

    const persistentNames = enclosing.scope instanceof MatlabFunctionScopeInfo
        ? new Set(parsePersistentDeclarations(sourceIndex, enclosing.scope).keys())
        : new Set<string>()
    const globalNames = new Set<string>([
        ...Array.from(enclosing.scope.globals),
        ...Array.from(globals.keys())
    ])

    for (const [varName, varInfo] of enclosing.scope.variables.entries()) {
        for (const def of varInfo.definitions) {
            const recovered = recoverDottedChainAt(sourceIndex, def.components)
            if (recovered.components.length >= 1 && areRangesEqual(recovered.components[0].range, range) && recovered.components.length === 1) {
                let kind: MultiSiteBindingKind = 'local_var'
                if (persistentNames.has(varName)) {
                    kind = 'persistent_var'
                } else if (globalNames.has(varName)) {
                    kind = 'global_var'
                } else if (
                    enclosing.scope instanceof MatlabFunctionScopeInfo &&
                    (enclosing.scope.inputArgs.has(varName) || enclosing.scope.outputArgs.has(varName))
                ) {
                    kind = 'parameter'
                }
                return {
                    kind,
                    entry,
                    codeInfo,
                    sourceIndex,
                    name: varName,
                    scopeLabel: enclosing.label,
                    range
                }
            }
            for (let idx = 1; idx < recovered.components.length; idx++) {
                if (areRangesEqual(recovered.components[idx].range, range)) {
                    const fieldPath = recovered.components.slice(0, idx + 1).map(c => c.name).join('.')
                    return {
                        kind: 'struct_field',
                        entry,
                        codeInfo,
                        sourceIndex,
                        name: fieldPath,
                        scopeLabel: enclosing.label,
                        range
                    }
                }
            }
        }
    }

    // Input/output parameter declared exclusively in function header with zero body assignments
    if (enclosing.scope instanceof MatlabFunctionScopeInfo) {
        const headerSpan = extractFunctionHeader(sourceIndex, enclosing.scope)
        if (headerSpan != null) {
            const headerRange = Range.create(
                enclosing.scope.range.start,
                sourceIndex.offsetToPosition(headerSpan.headerEndOffset)
            )
            if (isPositionWithinRange(range.start, headerRange)) {
                const sliced = sourceIndex.sliceRange(range)
                if (enclosing.scope.inputArgs.has(sliced) || enclosing.scope.outputArgs.has(sliced)) {
                    return {
                        kind: 'parameter',
                        entry,
                        codeInfo,
                        sourceIndex,
                        name: sliced,
                        scopeLabel: enclosing.label,
                        range
                    }
                }
            }
        }
    }

    return null
}

function renderSingleClassifiedTarget (
    target: ClassifiedTarget,
    fileInfoIndex: FileInfoIndex,
    multiSiteCount = 1
): string | null {
    switch (target.kind) {
        case 'function': {
            const header = extractFunctionHeader(target.sourceIndex, target.fnScope)
            if (header == null) {
                return null
            }
            const qual = describeFunctionQualification(target.fnScope, target.codeInfo)
            let methodAttrs: MethodBlockAttributes | null = null
            if (
                target.fnScope.parentScope instanceof MatlabClassdefInfo &&
                qual.ownerClassdef != null
            ) {
                methodAttrs = classifyMethodAttributes(
                    target.sourceIndex,
                    qual.ownerClassdef,
                    target.fnScope.range.start
                )
            }
            let helpText = extractPostHeaderHelpBlock(
                target.sourceIndex,
                header.headerEndLine + 1,
                target.fnScope.range.end.line - 1
            ) ?? extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.fnScope.range.start.line,
                target.fnScope.parentScope instanceof MatlabClassdefInfo
                    ? target.fnScope.parentScope.range.start.line + 1
                    : 0
            )

            if ((helpText == null || methodAttrs == null) && qual.ownerClassdef != null && !(target.fnScope.parentScope instanceof MatlabClassdefInfo)) {
                const protoFallback = findPrototypeHelpFallback(target.fnScope, qual.ownerClassdef, fileInfoIndex)
                if (helpText == null) {
                    helpText = protoFallback.helpText
                }
                if (methodAttrs == null) {
                    methodAttrs = protoFallback.methodAttrs
                }
            }

            const attrBadge = formatMethodAttributesBadge(methodAttrs, target.fnScope.functionInfo.isStaticMethod)
            const argsDisplay = extractArgumentsBlocksDisplay(target.sourceIndex, target.fnScope)

            const codeLines: string[] = []
            const metaParts = [qual.roleLabel]
            if (attrBadge.length > 0) {
                metaParts.push(attrBadge)
            }
            if (qual.qualifiedDisplayName != null) {
                codeLines.push(`% ${metaParts.join(' ')} — ${qual.qualifiedDisplayName}`)
            } else {
                codeLines.push(`% ${metaParts.join(' ')}`)
            }
            codeLines.push(header.headerText)
            if (argsDisplay != null) {
                codeLines.push(argsDisplay)
            }

            let md = '```matlab\n' + codeLines.join('\n') + '\n```'
            if (helpText != null) {
                md += '\n\n' + helpText
            }
            return truncateHoverMarkdown(md)
        }

        case 'method_prototype': {
            const header = extractPrototypeHeader(target.sourceIndex, target.proto)
            if (header == null) {
                return null
            }
            const className = target.classdefInfo.declarationNameId.name
            const pkg = target.codeInfo.package
            const qualClass = pkg.length > 0 ? `${pkg}.${className}` : className
            const methodAttrs = classifyMethodAttributes(
                target.sourceIndex,
                target.classdefInfo,
                target.proto.declarationNameId.range.start
            )
            const attrBadge = formatMethodAttributesBadge(methodAttrs, target.fnInfo.isStaticMethod)
            const helpText = extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.proto.range.start.line,
                target.classdefInfo.range.start.line + 1
            ) ?? extractPostHeaderHelpBlock(
                target.sourceIndex,
                header.headerEndLine + 1,
                target.classdefInfo.range.end.line - 1
            )

            const label = attrBadge.length > 0
                ? `% method prototype of ${qualClass} ${attrBadge} — ${qualClass}.${target.proto.declarationNameId.name}`
                : `% method prototype of ${qualClass} — ${qualClass}.${target.proto.declarationNameId.name}`
            let md = `\`\`\`matlab\n${label}\n${header.headerText}\n\`\`\``
            if (helpText != null) {
                md += '\n\n' + helpText
            }
            return truncateHoverMarkdown(md)
        }

        case 'classdef': {
            const header = extractClassdefHeader(target.sourceIndex, target.classdefInfo, target.codeInfo.package)
            if (header == null) {
                return null
            }
            const classAttrs = parseClassdefAttributes(target.sourceIndex, target.classdefInfo.range)
            const tags: string[] = []
            if (classAttrs.isAbstract === true) {
                tags.push('Abstract')
            }
            if (classAttrs.isSealed === true) {
                tags.push('Sealed')
            } else if (classAttrs.isEffectivelySealed === true) {
                tags.push('AllowedSubclasses = {}')
            }
            const helpText = extractPostHeaderHelpBlock(
                target.sourceIndex,
                header.headerEndLine + 1,
                target.classdefInfo.range.end.line - 1
            ) ?? extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.classdefInfo.range.start.line,
                0
            )
            const badge = tags.length > 0 ? ` (${tags.join(', ')})` : ''
            let md = `\`\`\`matlab\n% class${badge}\n${header.headerText}\n\`\`\``
            if (helpText != null) {
                md += '\n\n' + helpText
            }
            return truncateHoverMarkdown(md)
        }

        case 'property': {
            const enclosingBlock = target.classdefInfo.propertiesBlocks.find(b =>
                isPositionWithinRange(target.prop.range.start, b.range)
            )
            const stmt = extractSingleMemberDeclarationStatement(
                target.sourceIndex,
                target.prop.range,
                enclosingBlock?.range
            )
            if (stmt == null) {
                return null
            }
            const propAttrs = classifyPropertyAttributes(target.sourceIndex, target.classdefInfo, target.prop)
            const attrBadge = formatPropertyAttributesBadge(propAttrs)
            const pkg = target.codeInfo.package
            const qualClass = pkg.length > 0
                ? `${pkg}.${target.classdefInfo.declarationNameId.name}`
                : target.classdefInfo.declarationNameId.name
            const preHelp = extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.prop.range.start.line,
                (enclosingBlock?.range.start.line ?? target.classdefInfo.range.start.line) + 1
            )
            const docText = stmt.inlineDoc ?? preHelp
            const headerComment = attrBadge.length > 0
                ? `% property ${attrBadge} — ${qualClass}.${target.prop.name}`
                : `% property — ${qualClass}.${target.prop.name}`
            let md = `\`\`\`matlab\n${headerComment}\n${stmt.declarationCode}\n\`\`\``
            if (docText != null) {
                md += '\n\n' + docText
            }
            return truncateHoverMarkdown(md)
        }

        case 'enum_member': {
            const enclosingBlock = target.classdefInfo.enumerationsBlocks.find(b =>
                isPositionWithinRange(target.enumMember.range.start, b.range)
            )
            const stmt = extractSingleMemberDeclarationStatement(
                target.sourceIndex,
                target.enumMember.range,
                enclosingBlock?.range
            )
            if (stmt == null) {
                return null
            }
            const pkg = target.codeInfo.package
            const qualClass = pkg.length > 0
                ? `${pkg}.${target.classdefInfo.declarationNameId.name}`
                : target.classdefInfo.declarationNameId.name
            const preHelp = extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.enumMember.range.start.line,
                (enclosingBlock?.range.start.line ?? target.classdefInfo.range.start.line) + 1
            )
            const docText = stmt.inlineDoc ?? preHelp
            let md = `\`\`\`matlab\n% enumeration member — ${qualClass}.${target.enumMember.name}\n${stmt.declarationCode}\n\`\`\``
            if (docText != null) {
                md += '\n\n' + docText
            }
            return truncateHoverMarkdown(md)
        }

        case 'event': {
            const enclosingBlock = target.classdefInfo.eventsBlocks.find(b =>
                isPositionWithinRange(target.eventDecl.range.start, b.range)
            )
            const stmt = extractSingleMemberDeclarationStatement(
                target.sourceIndex,
                target.eventDecl.range,
                enclosingBlock?.range
            )
            if (stmt == null) {
                return null
            }
            const attrBadge = parseEventBlockAttributesBadge(
                target.sourceIndex,
                target.classdefInfo,
                target.eventDecl.range.start
            )
            const pkg = target.codeInfo.package
            const qualClass = pkg.length > 0
                ? `${pkg}.${target.classdefInfo.declarationNameId.name}`
                : target.classdefInfo.declarationNameId.name
            const preHelp = extractPreDeclarationHelpBlock(
                target.sourceIndex,
                target.eventDecl.range.start.line,
                (enclosingBlock?.range.start.line ?? target.classdefInfo.range.start.line) + 1
            )
            const docText = stmt.inlineDoc ?? preHelp
            const headerComment = attrBadge.length > 0
                ? `% event ${attrBadge} — ${qualClass}.${target.eventDecl.name}`
                : `% event — ${qualClass}.${target.eventDecl.name}`
            let md = `\`\`\`matlab\n${headerComment}\n${stmt.declarationCode}\n\`\`\``
            if (docText != null) {
                md += '\n\n' + docText
            }
            return truncateHoverMarkdown(md)
        }

        case 'script': {
            const stem = getFileStem(target.codeInfo.uri)
            const totalLines = target.sourceIndex.lineStarts.length - 1
            const helpText = extractPostHeaderHelpBlock(target.sourceIndex, 0, totalLines)
            let md = `\`\`\`matlab\n% script — ${stem}.m\n\`\`\``
            if (helpText != null) {
                md += '\n\n' + helpText
            }
            return truncateHoverMarkdown(md)
        }

        case 'persistent_var': {
            const sitesSuffix = multiSiteCount > 1 ? ` (${multiSiteCount} definition/write sites in ${target.scopeLabel})` : ` (in ${target.scopeLabel})`
            return truncateHoverMarkdown(`\`\`\`matlab\npersistent ${target.name} %${sitesSuffix}\n\`\`\``)
        }

        case 'global_var': {
            const sitesSuffix = multiSiteCount > 1 ? ` (${multiSiteCount} definition/write sites in ${target.scopeLabel})` : ` (in ${target.scopeLabel})`
            return truncateHoverMarkdown(`\`\`\`matlab\nglobal ${target.name} %${sitesSuffix}\n\`\`\``)
        }

        case 'parameter': {
            const sitesSuffix = multiSiteCount > 1 ? ` (${multiSiteCount} definition/write sites in ${target.scopeLabel})` : ` (in ${target.scopeLabel})`
            return truncateHoverMarkdown(`\`\`\`matlab\n% parameter${sitesSuffix}\n${target.name}\n\`\`\``)
        }

        case 'local_var': {
            const sitesSuffix = multiSiteCount > 1 ? ` (${multiSiteCount} definition/write sites in ${target.scopeLabel})` : ` (in ${target.scopeLabel})`
            return truncateHoverMarkdown(`\`\`\`matlab\n% local variable${sitesSuffix}\n${target.name}\n\`\`\``)
        }

        case 'struct_field': {
            const sitesSuffix = multiSiteCount > 1 ? ` (${multiSiteCount} field write sites in ${target.scopeLabel})` : ` (in ${target.scopeLabel})`
            return truncateHoverMarkdown(`\`\`\`matlab\n% struct field${sitesSuffix}\n${target.name}\n\`\`\``)
        }
    }
}

const MULTI_SITE_PRIORITY: Readonly<Record<MultiSiteBindingKind, number>> = {
    persistent_var: 4,
    global_var: 3,
    parameter: 2,
    local_var: 1,
    struct_field: 1
}

function isMultiSiteBinding (target: ClassifiedTarget): target is Extract<ClassifiedTarget, { kind: MultiSiteBindingKind }> {
    return (
        target.kind === 'persistent_var' ||
        target.kind === 'global_var' ||
        target.kind === 'parameter' ||
        target.kind === 'local_var' ||
        target.kind === 'struct_field'
    )
}

/**
 * Formats hover Markdown for an in-repo `resolved` definition result.
 * Returns `null` when no confident target match exists or multi-location targets conflict.
 */
export function formatResolvedHover (
    locations: readonly Location[],
    fileInfoIndex: FileInfoIndex
): string | null {
    if (locations.length === 0) {
        return null
    }
    const effective = selectPreferredTargetLocations(locations, fileInfoIndex)
    if (effective.length === 1) {
        const classified = classifyExactLocationInEntry(effective[0], fileInfoIndex)
        if (classified == null) {
            return null
        }
        return renderSingleClassifiedTarget(classified, fileInfoIndex, 1)
    }

    // Multiple resolved locations: only permitted when all sites represent homogeneous
    // variable/parameter/persistent/global bindings or struct-field writes of the same name in one scope.
    const bindings: Array<Extract<ClassifiedTarget, { kind: MultiSiteBindingKind }>> = []
    for (const loc of effective) {
        const classified = classifyExactLocationInEntry(loc, fileInfoIndex)
        if (classified == null || !isMultiSiteBinding(classified)) {
            return null
        }
        bindings.push(classified)
    }

    const first = bindings[0]
    const firstIsField = first.kind === 'struct_field'
    for (let i = 1; i < bindings.length; i++) {
        const cur = bindings[i]
        if (
            cur.entry.canonicalKey !== first.entry.canonicalKey ||
            cur.name !== first.name ||
            cur.scopeLabel !== first.scopeLabel ||
            (cur.kind === 'struct_field') !== firstIsField
        ) {
            return null
        }
    }

    let chosen = first
    for (const b of bindings) {
        if (MULTI_SITE_PRIORITY[b.kind] > MULTI_SITE_PRIORITY[chosen.kind]) {
            chosen = b
        }
    }
    return renderSingleClassifiedTarget(chosen, fileInfoIndex, bindings.length)
}

/**
 * Fallback hover checks when `DefinitionProvider` returns `status === 'not_found'`:
 * 1. Direct cursor on a bare `global G` declaration with no local assignments.
 * 2. Direct `(0, 0)` cursor on a verified MATLAB script file whose first line starts with `%` / `%{`.
 */
export function formatNotFoundFallbackHover (
    uri: string,
    position: Position,
    fileInfoIndex: FileInfoIndex
): string | null {
    const entry = fileInfoIndex.getEntry(uri)
    if (entry == null || entry.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
        return null
    }
    const codeInfo = entry.codeInfo
    const sourceIndex = SourceIndex.forNormalizedText(entry, entry.normalizedSourceText)

    // 1. Bare `global G` declaration recovery
    const enclosing = findInnermostEnclosingScope(codeInfo, position)
    const globals = parseGlobalDeclarations(sourceIndex, enclosing.scope)
    for (const [gName, gRanges] of globals.entries()) {
        for (const gRange of gRanges) {
            if (isPositionWithinRange(position, gRange)) {
                return renderSingleClassifiedTarget(
                    {
                        kind: 'global_var',
                        entry,
                        codeInfo,
                        sourceIndex,
                        name: gName,
                        scopeLabel: enclosing.label,
                        range: gRange
                    },
                    fileInfoIndex,
                    gRanges.length
                )
            }
        }
    }

    // 2. Direct `(0, 0)` script-header fallback ONLY on verified scripts starting with `%` or `%{`
    if (position.line === 0 && position.character === 0 && isVerifiedScriptCodeInfo(codeInfo)) {
        const firstLine = getLineSpan(sourceIndex, 0)
        if (firstLine?.rawLine.trimStart().startsWith('%') === true) {
            return renderSingleClassifiedTarget(
                {
                    kind: 'script',
                    entry,
                    codeInfo,
                    sourceIndex
                },
                fileInfoIndex,
                1
            )
        }
    }

    return null
}
