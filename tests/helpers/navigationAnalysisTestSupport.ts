// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as crypto from 'crypto'
import FileInfoIndex, { CodeInfo, FileIndexEntry } from '../../src/indexing/FileInfoIndex'
import type {
    CallEdge,
    ImplementationsResult,
    OutgoingCallee,
    ReferencesResult
} from '../../src/providers/navigation/MatlabNavigationProtocol'
import {
    normalizeMatlabSourceText,
    toCanonicalFileUri
} from '../../src/utils/CanonicalUriUtils'

export function assertCompleteNavigation<T extends ReferencesResult | ImplementationsResult> (
    result: T
): asserts result is T & { outcome: 'analyzed' } {
    assert.ok(result.outcome === 'analyzed')
    assert.deepStrictEqual(result.limitations, [])
    assert.deepStrictEqual(result.failedFiles, [])
    assert.deepStrictEqual(result.skippedFiles, [])
    if ('unresolvedCandidates' in result) {
        assert.deepStrictEqual(result.unresolvedCandidates, [])
        for (const file of result.files) {
            for (const site of file.sites) {
                assert.deepStrictEqual(Object.keys(site).sort(), ['ownerId', 'role', 'span'], file.revision.uri)
            }
        }
    } else {
        assert.ok('target' in result)
        assert.deepStrictEqual(result.unresolvedSuperclasses, [])
        assert.deepStrictEqual(result.cycles, [])
    }
}

export type IndexedOutgoingCallee = OutgoingCallee & { readonly calleeId: number }

export function resolveEdgeCallee (
    result: { readonly callees: readonly OutgoingCallee[] },
    edge: CallEdge
): OutgoingCallee {
    const callee = result.callees[edge.calleeId]
    assert.ok(callee != null, `Expected callee at index ${edge.calleeId}`)
    return callee
}

export function expandCallees (
    result: { readonly callees: readonly OutgoingCallee[] }
): IndexedOutgoingCallee[] {
    return result.callees.map((callee, calleeId) => ({ ...callee, calleeId }))
}

export interface CommittedSourceSeedOptions {
    readonly uri: string
    readonly rawSource: string | Buffer
    readonly codeInfo: CodeInfo
    readonly lifecycleState: 'open' | 'closed'
    readonly openVersion?: number
}

export interface CommittedSourceSeedResult {
    readonly canonicalUri: string
    readonly entry: Readonly<FileIndexEntry>
    readonly normalizedSourceText: string
    readonly sha256: string
}

export function sha256Hex (input: string | Buffer): string {
    const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input
    return crypto.createHash('sha256').update(buf).digest('hex')
}

/**
 * Seeds a file into `FileInfoIndex` through its normal token-checked commit path
 * with original bytes/text digest, normalized analysis text, `CodeInfo`, lifecycle,
 * and matching open version.
 */
export function commitNavigationFixtureSource (
    fileInfoIndex: FileInfoIndex,
    options: CommittedSourceSeedOptions
): CommittedSourceSeedResult {
    const canonicalUri = toCanonicalFileUri(options.uri)
    const rawText = typeof options.rawSource === 'string'
        ? options.rawSource
        : options.rawSource.toString('utf8')
    const sha256 = sha256Hex(options.rawSource)
    const normalizedSourceText = normalizeMatlabSourceText(rawText)

    const version = options.openVersion ?? 1
    const token = options.lifecycleState === 'closed'
        ? fileInfoIndex.invalidateForDiskMutation(canonicalUri)
        : fileInfoIndex.getEntry(canonicalUri)?.lifecycleState === 'open'
            ? fileInfoIndex.markDocumentChanged(canonicalUri, version)
            : fileInfoIndex.markDocumentOpen(canonicalUri, version)
    if (token == null) {
        throw new Error(`Cannot seed closed file while entry is open: ${canonicalUri}`)
    }
    const committed = fileInfoIndex.commitCodeInfo(canonicalUri, options.codeInfo, token, normalizedSourceText, sha256)
    const entry = fileInfoIndex.getEntry(canonicalUri)
    if (entry == null || committed == null || entry.codeInfo !== committed) {
        throw new Error(`Failed to commit navigation fixture source for ${canonicalUri}`)
    }

    return {
        canonicalUri,
        entry,
        normalizedSourceText,
        sha256
    }
}

export interface SimpleIdentifierBuildSpec {
    readonly line: number
    readonly col: number
    readonly text: string
}

export function makeRawIdentifier (
    line: number,
    col: number,
    dottedText: string
): CodeInfo['globalScope']['variableDefinitions'][number] {
    const parts = dottedText.split('.')
    const components: Array<{ name: string, range: [number, number, number, number] }> = []
    let cursor = col
    for (const part of parts) {
        components.push({
            name: part,
            range: [line, cursor, line, cursor + part.length]
        })
        cursor += part.length + 1
    }
    return {
        name: dottedText,
        range: [line, col, line, col + dottedText.length],
        components
    }
}

const MATLAB_KEYWORDS = new Set([
    'function', 'end', 'if', 'else', 'elseif', 'for', 'while', 'switch', 'case',
    'otherwise', 'try', 'catch', 'return', 'break', 'continue', 'classdef',
    'properties', 'methods', 'events', 'enumeration', 'arguments', 'global',
    'persistent', 'parfor', 'spmd'
])

/**
 * Builds realistic `CodeInfo` for navigation test fixtures (functions, local helpers,
 * scripts with explicit `%%` sections, struct-field writes/reads, classdefs with
 * prototypes, external `@Class` methods, and `+package` files).
 */
export function buildNavigationCodeInfo (
    source: string,
    options: {
        readonly pkg?: string
        readonly classDefFolder?: string
        readonly isExternalClassMethod?: boolean
        readonly parseEventsBlocks?: boolean
        readonly parseNestedFunctions?: boolean
    } = {}
): CodeInfo {
    const normalized = normalizeMatlabSourceText(source)
    const lines = normalized.split('\n')
    const pkg = options.pkg ?? ''

    // Detect classdef file
    const classMatchLine = lines.findIndex(l => /^\s*classdef\b/.test(l))
    if (classMatchLine >= 0) {
        const line = lines[classMatchLine]
        const cm = /^\s*classdef(?:\s*\([^)]*\))?\s+([A-Za-z]\w*)(?:\s*<\s*(.+))?/.exec(line)
        const className = cm?.[1] ?? 'Class'
        const nameCol = line.indexOf(className, line.indexOf('classdef') + 8)
        const baseClasses: Array<{ name: string, range: [number, number, number, number] }> = []
        if (cm?.[2] != null) {
            const baseRaw = cm[2].split('%')[0]
            let searchFrom = line.indexOf('<') + 1
            for (const part of baseRaw.split('&')) {
                const trimmed = part.trim()
                if (trimmed.length > 0) {
                    const col = line.indexOf(trimmed, searchFrom)
                    baseClasses.push({ name: trimmed, range: [classMatchLine, col, classMatchLine, col + trimmed.length] })
                    searchFrom = col + trimmed.length
                }
            }
        }
        const nestedScopes: CodeInfo['globalScope']['functionScopes'] = []
        const methodsBlocks: Array<{ name: string, range: [number, number, number, number] }> = []
        const propertiesBlocks: Array<{ name: string, range: [number, number, number, number] }> = []
        const enumerationsBlocks: Array<{ name: string, range: [number, number, number, number] }> = []
        const eventsBlocks: Array<{ name: string, range: [number, number, number, number] }> = []
        const properties: Array<{ name: string, range: [number, number, number, number], isPublic: boolean }> = []
        const enumerations: Array<{ name: string, range: [number, number, number, number], isPublic: boolean }> = []
        let inMethods = false
        let inMethodsStatic = false
        let inMethodsPublic = true
        let inProperties = false
        let inEnumerations = false
        let inEvents = false
        let methodsStartLine = -1
        let propsStartLine = -1
        let enumStartLine = -1
        let eventsStartLine = -1
        let endLine = lines.length - 1
        while (endLine > 0 && lines[endLine].trim() === '') {
            endLine -= 1
        }

        for (let li = classMatchLine + 1; li <= endLine; li++) {
            const trimmed = lines[li].trim()
            if (/^methods\b/.test(trimmed)) {
                inMethods = true
                inMethodsStatic = /\bStatic\b/i.test(trimmed) && !/\bStatic\s*=\s*false\b/i.test(trimmed)
                inMethodsPublic = !/\bAccess\s*=\s*private\b/i.test(trimmed)
                methodsStartLine = li
                continue
            }
            if (/^properties\b/.test(trimmed)) {
                inProperties = true
                propsStartLine = li
                continue
            }
            if (/^enumeration\b/.test(trimmed)) {
                inEnumerations = true
                enumStartLine = li
                continue
            }
            if (options.parseEventsBlocks === true && /^events\b/.test(trimmed)) {
                inEvents = true
                eventsStartLine = li
                continue
            }
            if (trimmed === 'end') {
                if (inMethods) {
                    const startCol = Math.max(0, lines[methodsStartLine].search(/\S/))
                    methodsBlocks.push({ name: 'methods', range: [methodsStartLine, startCol, li, lines[li].length] })
                    inMethods = false
                } else if (inProperties) {
                    const startCol = Math.max(0, lines[propsStartLine].search(/\S/))
                    propertiesBlocks.push({ name: 'properties', range: [propsStartLine, startCol, li, lines[li].length] })
                    inProperties = false
                } else if (inEnumerations) {
                    const startCol = Math.max(0, lines[enumStartLine].search(/\S/))
                    enumerationsBlocks.push({ name: 'enumeration', range: [enumStartLine, startCol, li, lines[li].length] })
                    inEnumerations = false
                } else if (inEvents) {
                    const startCol = Math.max(0, lines[eventsStartLine].search(/\S/))
                    eventsBlocks.push({ name: 'events', range: [eventsStartLine, startCol, li, lines[li].length] })
                    inEvents = false
                }
                continue
            }
            if (inProperties && trimmed.length > 0 && !trimmed.startsWith('%')) {
                const pm = /^([A-Za-z]\w*)/.exec(trimmed)
                if (pm != null) {
                    const col = lines[li].indexOf(pm[1])
                    properties.push({ name: pm[1], range: [li, col, li, col + pm[1].length], isPublic: true })
                }
                continue
            }
            if (inEnumerations && trimmed.length > 0 && !trimmed.startsWith('%')) {
                const em = /^([A-Za-z]\w*)/.exec(trimmed)
                if (em != null) {
                    const col = lines[li].indexOf(em[1])
                    enumerations.push({ name: em[1], range: [li, col, li, col + em[1].length], isPublic: true })
                }
                continue
            }
            if (inMethods && trimmed.length > 0 && !trimmed.startsWith('%')) {
                const parsedMethod = tryParseEndTerminatedFunction(lines, li, endLine, {
                    isPublic: inMethodsPublic,
                    isConstructor: fnName => fnName === className,
                    isStaticMethod: inMethodsStatic,
                    inheritedVars: new Set(),
                    parseNestedFunctions: options.parseNestedFunctions === true
                })
                if (parsedMethod != null) {
                    nestedScopes.push(parsedMethod.fn)
                    li = parsedMethod.endLine
                } else {
                    // Method prototype signature line like `y = compute(obj, x)`
                    const protoM = /^\s*(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*)\s*\(([^)]*)\)/.exec(lines[li])
                    if (protoM != null) {
                        const fnName = protoM[3]
                        const eqIdx = lines[li].indexOf('=')
                        const fnCol = lines[li].indexOf(fnName, eqIdx >= 0 ? eqIdx + 1 : 0)
                        const startCol = lines[li].search(/\S/)
                        const outRaw = protoM[1] ?? protoM[2] ?? ''
                        const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
                        const inRaw = protoM[4] ?? ''
                        const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
                        nestedScopes.push({
                            declarationNameId: { name: fnName, range: [li, fnCol, li, fnCol + fnName.length] },
                            range: [li, startCol, li, lines[li].trimEnd().length],
                            isPublic: inMethodsPublic,
                            isPrototype: true,
                            isConstructor: fnName === className,
                            isStaticMethod: inMethodsStatic,
                            variableDefinitions: [],
                            variableReferences: [],
                            functionOrUnboundReferences: [],
                            globals: [],
                            nestedScopes: [],
                            inputArgs: inputs,
                            outputArgs: outputs,
                            argumentsBlocks: []
                        })
                    }
                }
            }
        }

        return {
            package: pkg,
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: true,
            ...(options.classDefFolder != null ? { classDefFolder: options.classDefFolder } : {}),
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                classScope: {
                    declarationNameId: { name: className, range: [classMatchLine, nameCol, classMatchLine, nameCol + className.length] },
                    range: [classMatchLine, 0, endLine, lines[endLine].length],
                    isPublic: true,
                    baseClasses,
                    propertiesBlocks,
                    enumerationsBlocks,
                    methodsBlocks,
                    eventsBlocks,
                    properties,
                    enumerations,
                    nestedScopes
                },
                functionScopes: []
            }
        }
    }

    // Collect top-level functions and explicit `%%` sections
    const fnHeaders: Array<{ line: number, name: string, nameCol: number, inputs: string[], outputs: string[] }> = []
    for (let li = 0; li < lines.length; li++) {
        const m = /^\s*function\s+(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*)(?:\s*\(([^)]*)\))?/.exec(lines[li])
        if (m != null) {
            const name = m[3]
            const fnEnd = lines[li].indexOf('function') + 8
            const eqIdx = lines[li].indexOf('=', fnEnd)
            const nameCol = lines[li].indexOf(name, eqIdx >= 0 ? eqIdx + 1 : fnEnd)
            const outRaw = m[1] ?? m[2] ?? ''
            const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            const inRaw = m[4] ?? ''
            const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            fnHeaders.push({ line: li, name, nameCol, inputs, outputs })
        }
    }

    const firstFnLine = fnHeaders.length > 0 ? fnHeaders[0].line : lines.length
    const hasExecutableBeforeFirstFn = lines
        .slice(0, firstFnLine)
        .some(line => {
            const trimmed = line.trim()
            return trimmed.length > 0 && !trimmed.startsWith('%')
        })
    const isScript = fnHeaders.length === 0 || hasExecutableBeforeFirstFn

    // Scan script top-level statements & explicit sections (before first local function)
    const sections: CodeInfo['sections'] = []
    let globalVarDefs: CodeInfo['globalScope']['variableDefinitions'] = []
    let globalVarRefs: CodeInfo['globalScope']['variableReferences'] = []
    let globalUnboundRefs: CodeInfo['globalScope']['functionOrUnboundReferences'] = []

    if (isScript) {
        let lastScriptLine = firstFnLine - 1
        while (lastScriptLine > 0 && lines[lastScriptLine].trim() === '') {
            lastScriptLine -= 1
        }
        const scanned = scanBodyStatements(lines, 0, lastScriptLine, new Set())
        globalVarDefs = scanned.varDefs
        globalVarRefs = scanned.varRefs
        globalUnboundRefs = scanned.unboundRefs

        const sectionStarts: Array<{ line: number, name: string }> = []
        for (let li = 0; li <= lastScriptLine; li++) {
            const sm = /^\s*%%\s*(.*)$/.exec(lines[li])
            if (sm != null) {
                sectionStarts.push({ line: li, name: sm[1].trim() || `Section ${sectionStarts.length + 1}` })
            }
        }
        for (let i = 0; i < sectionStarts.length; i++) {
            const startLine = sectionStarts[i].line
            const endLine = i + 1 < sectionStarts.length ? sectionStarts[i + 1].line - 1 : lastScriptLine
            sections.push({
                name: sectionStarts[i].name,
                range: [startLine, 0, endLine, lines[endLine].length],
                isExplicit: true
            })
        }
    }

    const functionScopes: CodeInfo['globalScope']['functionScopes'] = []
    if (fnHeaders.length > 0) {
        let structuredOk = false
        const structured: CodeInfo['globalScope']['functionScopes'] = []
        if (options.parseNestedFunctions === true) {
            const lastNonEmptyLine = (() => {
                let idx = lines.length - 1
                while (idx > 0 && lines[idx].trim() === '') idx -= 1
                return idx
            })()
            structuredOk = true
            let cursor = firstFnLine
            while (cursor <= lastNonEmptyLine) {
                const trimmed = lines[cursor].trim()
                if (trimmed.length === 0 || trimmed.startsWith('%')) {
                    cursor += 1
                    continue
                }
                const parsed = tryParseEndTerminatedFunction(lines, cursor, lastNonEmptyLine, {
                    isPublic: structured.length === 0 && !isScript,
                    isConstructor: () => false,
                    isStaticMethod: false,
                    inheritedVars: new Set(),
                    parseNestedFunctions: true
                })
                if (parsed == null || !parsed.hasExplicitEnd) {
                    structuredOk = false
                    break
                }
                structured.push(parsed.fn)
                cursor = parsed.endLine + 1
            }
        }
        if (structuredOk && structured.length > 0) {
            functionScopes.push(...structured)
        } else {
            for (let i = 0; i < fnHeaders.length; i++) {
                const cur = fnHeaders[i]
                let endLine = i + 1 < fnHeaders.length ? fnHeaders[i + 1].line - 1 : lines.length - 1
                while (endLine > cur.line && lines[endLine].trim() === '') {
                    endLine -= 1
                }
                const { varDefs, varRefs, unboundRefs } = scanBodyStatements(
                    lines,
                    cur.line + 1,
                    endLine - 1,
                    new Set([...cur.inputs, ...cur.outputs])
                )
                functionScopes.push({
                    declarationNameId: {
                        name: cur.name,
                        range: [cur.line, cur.nameCol, cur.line, cur.nameCol + cur.name.length]
                    },
                    range: [cur.line, 0, endLine, lines[endLine].length],
                    isPublic: i === 0 && !isScript,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: varDefs,
                    variableReferences: varRefs,
                    functionOrUnboundReferences: unboundRefs,
                    globals: [],
                    nestedScopes: [],
                    inputArgs: cur.inputs,
                    outputArgs: cur.outputs,
                    argumentsBlocks: []
                })
            }
        }
    }

    return {
        package: pkg,
        sections,
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: options.isExternalClassMethod === true,
        ...(options.classDefFolder != null ? { classDefFolder: options.classDefFolder } : {}),
        globalScope: {
            variableDefinitions: globalVarDefs,
            variableReferences: globalVarRefs,
            functionOrUnboundReferences: globalUnboundRefs,
            globals: [],
            functionScopes
        }
    }
}

function tryParseEndTerminatedFunction (
    lines: readonly string[],
    startLine: number,
    maxLine: number,
    options: {
        readonly isPublic: boolean
        readonly isConstructor: (fnName: string) => boolean
        readonly isStaticMethod: boolean
        readonly inheritedVars: ReadonlySet<string>
        readonly parseNestedFunctions: boolean
    }
): {
    readonly fn: CodeInfo['globalScope']['functionScopes'][number]
    readonly endLine: number
    readonly hasExplicitEnd: boolean
} | null {
    const fm = /^\s*function\s+(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*(?:\.[A-Za-z]\w*)?)(?:\s*\(([^)]*)\))?/.exec(lines[startLine])
    if (fm == null) {
        return null
    }
    const fnName = fm[3]
    const fnEndKeyword = lines[startLine].indexOf('function') + 8
    const eqIdx = lines[startLine].indexOf('=', fnEndKeyword)
    const fnCol = lines[startLine].indexOf(fnName, eqIdx >= 0 ? eqIdx + 1 : fnEndKeyword)
    const outRaw = fm[1] ?? fm[2] ?? ''
    const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
    const inRaw = fm[4] ?? ''
    const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
    const localKnownVars = new Set<string>([...options.inheritedVars, ...inputs, ...outputs])

    const nestedScopes: CodeInfo['globalScope']['functionScopes'] = []
    const excludedRanges: Array<[number, number]> = []
    let fnEnd = startLine
    let hasExplicitEnd = false
    let blockDepth = 0
    for (let j = startLine + 1; j <= maxLine; j++) {
        const bodyTrimmed = lines[j].trim()
        if (bodyTrimmed.startsWith('%') || bodyTrimmed.length === 0) {
            continue
        }
        if (options.parseNestedFunctions && /^function\b/.test(bodyTrimmed)) {
            const nested = tryParseEndTerminatedFunction(lines, j, maxLine, {
                isPublic: false,
                isConstructor: () => false,
                isStaticMethod: false,
                inheritedVars: localKnownVars,
                parseNestedFunctions: true
            })
            if (nested == null || !nested.hasExplicitEnd) {
                return null
            }
            nestedScopes.push(nested.fn)
            excludedRanges.push([j, nested.endLine])
            j = nested.endLine
            continue
        }
        if (/^(?:if|for|parfor|while|switch|try|spmd|arguments)\b/.test(bodyTrimmed)) {
            blockDepth += 1
        } else if (bodyTrimmed === 'end') {
            if (blockDepth === 0) {
                fnEnd = j
                hasExplicitEnd = true
                break
            }
            blockDepth -= 1
        }
    }

    const { varDefs, varRefs, unboundRefs } = scanBodyStatements(
        lines,
        startLine + 1,
        hasExplicitEnd ? fnEnd - 1 : maxLine,
        localKnownVars,
        excludedRanges
    )
    return {
        fn: {
            declarationNameId: { name: fnName, range: [startLine, fnCol, startLine, fnCol + fnName.length] },
            range: [startLine, 0, fnEnd, lines[fnEnd].length],
            isPublic: options.isPublic,
            isPrototype: false,
            isConstructor: options.isConstructor(fnName),
            isStaticMethod: options.isStaticMethod,
            variableDefinitions: varDefs,
            variableReferences: varRefs,
            functionOrUnboundReferences: unboundRefs,
            globals: [],
            nestedScopes,
            inputArgs: inputs,
            outputArgs: outputs,
            argumentsBlocks: []
        },
        endLine: fnEnd,
        hasExplicitEnd
    }
}

function scanBodyStatements (
    lines: readonly string[],
    startLine: number,
    endLine: number,
    knownVars: Set<string>,
    excludedRanges: readonly (readonly [number, number])[] = []
): {
    varDefs: CodeInfo['globalScope']['variableDefinitions']
    varRefs: CodeInfo['globalScope']['variableReferences']
    unboundRefs: CodeInfo['globalScope']['functionOrUnboundReferences']
} {
    const isExcluded = (line: number): boolean => excludedRanges.some(([s, e]) => line >= s && line <= e)
    const varDefs: CodeInfo['globalScope']['variableDefinitions'] = []
    const varRefs: CodeInfo['globalScope']['variableReferences'] = []
    const unboundRefs: CodeInfo['globalScope']['functionOrUnboundReferences'] = []

    // First pass: collect LHS variable roots
    for (let li = startLine; li <= endLine; li++) {
        if (isExcluded(li)) {
            continue
        }
        const code = lines[li].split('%')[0]
        const lhsM = /^\s*([A-Za-z]\w*(?:\.[A-Za-z]\w*)*)\s*=(?!=)/.exec(code)
        if (lhsM != null) {
            const root = lhsM[1].split('.')[0]
            knownVars.add(root)
        }
    }

    // Second pass: collect definitions, variable refs, and unbound/function refs
    for (let li = startLine; li <= endLine; li++) {
        if (isExcluded(li)) {
            continue
        }
        const line = lines[li]
        const commentIdx = line.indexOf('%')
        const code = commentIdx >= 0 ? line.slice(0, commentIdx) : line
        if (code.trim().length === 0) {
            continue
        }

        let scanStart = 0
        const lhsM = /^(\s*)([A-Za-z]\w*(?:\.[A-Za-z]\w*)*)\s*=(?!=)/.exec(code)
        if (lhsM != null) {
            const lhsText = lhsM[2]
            const lhsCol = lhsM[1].length
            varDefs.push(makeRawIdentifier(li, lhsCol, lhsText))
            scanStart = lhsM[0].length
        }

        const importM = /^(\s*)import\s+([A-Za-z]\w*(?:\.[A-Za-z]\w*)*(?:\.\*)?)/.exec(code)
        if (importM != null) {
            const impCol = importM[1].length
            unboundRefs.push(makeRawIdentifier(li, impCol, 'import'))
            continue
        }

        const re = /\b([A-Za-z]\w*(?:\.[A-Za-z]\w*)*)\b/g
        re.lastIndex = scanStart
        let m = re.exec(code)
        while (m != null) {
            const token = m[1]
            const col = m.index
            const root = token.split('.')[0]
            if (!MATLAB_KEYWORDS.has(root)) {
                if (knownVars.has(root)) {
                    varRefs.push(makeRawIdentifier(li, col, token))
                } else {
                    unboundRefs.push(makeRawIdentifier(li, col, token))
                }
            }
            m = re.exec(code)
        }
    }

    return { varDefs, varRefs, unboundRefs }
}
