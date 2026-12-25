// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import MatlabNavigationSession, { NavigationSessionDependencies } from '../../src/indexing/MatlabNavigationSession'
import { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import FieldPathProvider, { FieldPathProviderDependencies } from '../../src/providers/navigation/FieldPathProvider'
import { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import { RenameEnvironmentInfo } from '../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'

type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

export function computeSourceDigest (source: string): string {
    return crypto.createHash('sha256').update(Buffer.from(source, 'utf8')).digest('hex')
}

export function makeResolvedPathResult (uri: string): PathResolutionResult {
    const canonicalUri = toCanonicalFileUri(uri)
    const fsPath = tryGetNormalizedFsPath(canonicalUri)
    if (fsPath == null) {
        throw new Error(`Expected filesystem path for URI: ${canonicalUri}`)
    }
    return {
        status: 'resolved',
        uri: canonicalUri,
        canonicalKey: canonicalFileKey(canonicalUri),
        fsPath
    }
}

export function makeFieldAnalysisSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: true,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

export function buildFunctionCodeInfo (source: string, pkg = ''): CodeInfo {
    const lines = source.split('\n')
    const fnStarts: Array<{
        line: number
        name: string
        nameCol: number
        inputs: string[]
        outputs: string[]
    }> = []

    for (let li = 0; li < lines.length; li++) {
        const m = /^\s*function\s+(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*)(?:\s*\(([^)]*)\))?/.exec(lines[li])
        if (m != null) {
            const name = m[3]
            const fnKeywordEnd = lines[li].indexOf('function') + 8
            const eqIdx = lines[li].indexOf('=', fnKeywordEnd)
            const searchFrom = eqIdx >= 0 ? eqIdx + 1 : fnKeywordEnd
            const nameCol = lines[li].indexOf(name, searchFrom)
            const outRaw = m[1] ?? m[2] ?? ''
            const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            const inRaw = m[4] ?? ''
            const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            fnStarts.push({ line: li, name, nameCol, inputs, outputs })
        }
    }

    const functionScopes: RawFunctionInfo[] = []
    for (let i = 0; i < fnStarts.length; i++) {
        const cur = fnStarts[i]
        const endLine = i + 1 < fnStarts.length ? fnStarts[i + 1].line - 1 : lines.length - 1
        const varDefs: RawFunctionInfo['variableDefinitions'] = []
        const unboundRefs: RawFunctionInfo['functionOrUnboundReferences'] = []

        for (let li = cur.line + 1; li <= endLine; li++) {
            const assignMatch = /^\s*([A-Za-z]\w*)\s*=(?!=)/.exec(lines[li])
            if (assignMatch != null) {
                const vName = assignMatch[1]
                const col = lines[li].indexOf(vName)
                varDefs.push({
                    name: vName,
                    range: [li, col, li, col + vName.length],
                    components: [{ name: vName, range: [li, col, li, col + vName.length] }]
                })
            }
            for (const builtin of ['eval', 'evalc', 'evalin', 'assignin', 'run', 'import']) {
                const re = new RegExp(`\\b${builtin}\\b`, 'g')
                let bm = re.exec(lines[li])
                while (bm != null) {
                    unboundRefs.push({
                        name: builtin,
                        range: [li, bm.index, li, bm.index + builtin.length],
                        components: [{ name: builtin, range: [li, bm.index, li, bm.index + builtin.length] }]
                    })
                    bm = re.exec(lines[li])
                }
            }
        }

        functionScopes.push({
            declarationNameId: {
                name: cur.name,
                range: [cur.line, cur.nameCol, cur.line, cur.nameCol + cur.name.length]
            },
            range: [cur.line, 0, endLine, lines[endLine].length],
            isPublic: true,
            isPrototype: false,
            isConstructor: false,
            isStaticMethod: false,
            variableDefinitions: varDefs,
            variableReferences: [],
            functionOrUnboundReferences: unboundRefs,
            globals: [],
            nestedScopes: [],
            inputArgs: cur.inputs,
            outputArgs: cur.outputs,
            argumentsBlocks: []
        })
    }

    return {
        package: pkg,
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes
        }
    }
}

export function makeDefaultRenameEnvironmentInfo (): RenameEnvironmentInfo {
    return {
        namelengthmax: 63,
        keywords: new Set(['if', 'end', 'function']),
        matlabRelease: 'R2026b',
        isR2019bOrLater: true,
        isR2026aOrLater: true
    }
}

export function createTestFieldProvider (
    deps: Omit<FieldPathProviderDependencies, 'navigation'>,
    documentIndexer: Pick<DocumentIndexer, 'ensureAllOpenDocumentsIndexed'>
): FieldPathProvider {
    const navigation = new MatlabNavigationSession({
        ...deps,
        indexer: {},
        documentIndexer: { ...documentIndexer, ensureDocumentParsed: async () => true }
    } as unknown as NavigationSessionDependencies)
    return new FieldPathProvider({ ...deps, navigation })
}

export type { FileInfoIndex }
