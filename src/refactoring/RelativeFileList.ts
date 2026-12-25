// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import * as fs from 'fs'
import { Location } from 'vscode-languageserver'
import { evaluatePurePathExpression } from '../indexing/DynamicDispatchAnalyzer'
import { MatlabCodeInfo, MatlabFunctionScopeInfo } from '../indexing/FileInfoIndex'
import { collectOwnedScopes, parsePersistentDeclarations, SourceIndex } from '../indexing/MatlabSourceRecovery'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'

function hasDescendantNestedUseOrMutation (scope: MatlabFunctionScopeInfo, varName: string): boolean {
    for (const child of scope.functionScopes.values()) {
        const childScope = child.functionScopeInfo
        if (childScope == null) continue
        if (childScope.inputArgs.has(varName) || childScope.outputArgs.has(varName) || childScope.globals.has(varName)) {
            continue
        }
        const info = childScope.variables.get(varName)
        if ((info?.definitions.length ?? 0) > 0 || (info?.references.length ?? 0) > 0) {
            return true
        }
        if (hasDescendantNestedUseOrMutation(childScope, varName)) {
            return true
        }
    }
    return false
}

/**
 * Identify literal file names used exclusively by a single `dir(fullfile(root, names(i)))`.
 * Both bindings must be local, single-assignment, and unshared so renaming a file cannot
 * mutate a filename array used against other directories or returned/logged elsewhere.
 */
export function relativeFileListSites (
    code: MatlabCodeInfo, source: SourceIndex, oldName: string, targetKey: string
): Location[] {
    const filename = oldName + '.m'
    const file = tryGetNormalizedFsPath(code.uri)
    if (file == null || !source.text.includes(filename)) return []
    const privateDir = path.join(path.dirname(file), 'private')
    const hasPrivateShadow = (name: string): boolean => {
        try {
            return fs.existsSync(path.join(privateDir, `${name}.m`))
        } catch {
            return false
        }
    }
    const sites: Location[] = []
    for (const ctx of collectOwnedScopes(code, source)) {
        const scope = ctx.scope
        if (!(scope instanceof MatlabFunctionScopeInfo)) continue
        const persistentVars = parsePersistentDeclarations(source, scope)
        const ancestorPersistentVars = ctx.parentFunctionScopes.map(p => parsePersistentDeclarations(source, p))
        const scopeImports = ctx.importTable.getScopeImports()
        const isBoundInScope = (s: MatlabFunctionScopeInfo, pVars: ReadonlyMap<string, unknown>, name: string): boolean => (
            s.variables.has(name) ||
            s.inputArgs.has(name) ||
            s.outputArgs.has(name) ||
            s.globals.has(name) ||
            pVars.has(name)
        )
        const isShadowed = (name: string): boolean => (
            scope.functionScopes.has(name) ||
            ctx.parentFunctionScopes.some(p => p.functionScopes.has(name)) ||
            code.globalScopeInfo.functionScopes.has(name) ||
            isBoundInScope(scope, persistentVars, name) ||
            ctx.parentFunctionScopes.some((p, idx) => isBoundInScope(p, ancestorPersistentVars[idx], name)) ||
            scopeImports.exactByAlias.has(name) ||
            scopeImports.wildcardPrefixes.length > 0 ||
            hasPrivateShadow(name)
        )
        if (['dir', 'fullfile', 'mfilename', 'fileparts'].some(isShadowed)) continue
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
            const varInfo = scope.variables.get(names)
            const definitions = varInfo?.definitions
            const sharedWithAncestorOrSibling = ctx.parentFunctionScopes.some((p, idx) =>
                isBoundInScope(p, ancestorPersistentVars[idx], names) ||
                Array.from(p.functionScopes.values()).some(sib =>
                    sib.functionScopeInfo != null &&
                    sib.functionScopeInfo !== scope &&
                    (
                        sib.functionScopeInfo.variables.has(names) ||
                        hasDescendantNestedUseOrMutation(sib.functionScopeInfo, names)
                    )
                )
            )
            if (
                definitions?.length !== 1 ||
                scope.inputArgs.has(names) ||
                scope.outputArgs.has(names) ||
                scope.globals.has(names) ||
                persistentVars.has(names) ||
                hasDescendantNestedUseOrMutation(scope, names) ||
                sharedWithAncestorOrSibling
            ) {
                continue
            }
            // Only rewrite the array literal when `names` has no other read outside this verified
            // `dir(fullfile(root, names(i)))` call (e.g. another directory, logging, or assertions).
            const fullfileIdx = use[0].indexOf('fullfile(')
            const commaIdx = use[0].indexOf(',', fullfileIdx + 'fullfile('.length)
            const namesRelIdx = commaIdx >= 0 ? use[0].indexOf(names, commaIdx + 1) : -1
            if (namesRelIdx < 0) continue
            const useNamesOffset = start + namesRelIdx
            const otherRead = (varInfo?.references ?? []).some(ref => {
                const refOffset = source.positionToOffset(ref.range.start)
                return refOffset !== useNamesOffset
            })
            if (otherRead) continue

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
