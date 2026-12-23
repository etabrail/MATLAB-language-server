// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import { Location } from 'vscode-languageserver'
import { evaluatePurePathExpression } from '../indexing/DynamicDispatchAnalyzer'
import { MatlabCodeInfo, MatlabFunctionScopeInfo } from '../indexing/FileInfoIndex'
import { collectOwnedScopes, SourceIndex } from '../indexing/MatlabSourceRecovery'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

/**
 * Identify literal file names used by dir(fullfile(root, names(i))).
 * Both bindings must be local and single-assignment. Only change the stem of
 * a literal in the array whose resolved absolute file is the move source.
 */
export function relativeFileListSites (
    code: MatlabCodeInfo, source: SourceIndex, oldName: string, targetKey: string
): Location[] {
    const filename = oldName + '.m'
    const file = tryGetNormalizedFsPath(code.uri)
    if (file == null || !source.text.includes(filename)) return []
    const sites: Location[] = []
    for (const ctx of collectOwnedScopes(code, source)) {
        const scope = ctx.scope
        if (!(scope instanceof MatlabFunctionScopeInfo)) continue
        if (['dir', 'fullfile', 'mfilename', 'fileparts'].some(name =>
            scope.functionScopes.has(name) || code.globalScopeInfo.functionScopes.has(name) || scope.variables.has(name))) continue
        if (canonicalFileKey(path.join(path.dirname(file), filename)) === targetKey) {
            for (const call of scope.functionOrUnboundReferences.get('fullfile')?.references ?? []) {
                if (call.components.length !== 1) continue
                const start = source.positionToOffset(call.range.start)
                const direct = /^fullfile\(\s*fileparts\(\s*mfilename\(\s*(['"])fullpath\1\s*\)\s*\)\s*,\s*(['"])(\w+\.m)\2\s*\)/.exec(source.text.slice(start))
                if (direct?.[3] !== filename) continue
                const from = start + direct[0].lastIndexOf(filename)
                sites.push(Location.create(code.uri, source.rangeFromOffsets(from, from + oldName.length)))
            }
        }
        for (const call of scope.functionOrUnboundReferences.get('dir')?.references ?? []) {
            if (call.components.length !== 1) continue
            const start = source.positionToOffset(call.range.start)
            const use = /^dir\(\s*fullfile\(\s*([A-Za-z]\w*)\s*,\s*([A-Za-z]\w*)\(\s*[A-Za-z]\w*\s*\)\s*\)\s*\)/.exec(source.text.slice(start))
            if (use == null) continue
            const [, root, names] = use
            const definitions = scope.variables.get(names)?.definitions
            if (definitions?.length !== 1 || scope.inputArgs.has(names) || scope.globals.has(names)) continue
            const lhs = definitions[0]
            const base = source.positionToOffset(lhs.range.end)
            if (base >= start || lhs.components.length !== 1) continue
            const binding = /^\s*=\s*\[([^\]]+)\]\s*;/.exec(source.text.slice(base, start))
            if (binding == null) continue
            const list = binding[1]
            const joined = list.replace(/\.\.\.[ \t]*\r?\n/g, ' ')
            if (!/^\s*"[A-Za-z]\w*\.m"(?:\s*,\s*"[A-Za-z]\w*\.m")*\s*$/.test(joined)) continue

            const arg = start + use[0].indexOf(root, use[0].indexOf('fullfile(') + 'fullfile('.length)
            const directory = evaluatePurePathExpression(
                source, { startOffset: arg, endOffset: arg + root.length }, scope, file, code.conditionalBlocks,
                start, 0, new Set(), undefined, { ...ctx, codeInfo: code }
            )
            if (directory == null || !path.isAbsolute(directory) || canonicalFileKey(path.join(directory, filename)) !== targetKey) continue
            const offset = base + binding[0].indexOf('[') + 1
            for (const literal of list.matchAll(/"([A-Za-z]\w*\.m)"/g)) {
                if (literal[1] !== filename) continue
                const from = offset + literal.index + 1
                sites.push(Location.create(code.uri, source.rangeFromOffsets(from, from + oldName.length)))
            }
        }
    }
    return sites
}
