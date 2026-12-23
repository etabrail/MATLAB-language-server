// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { canonicalFileKey, tryGetNormalizedFsPath } from '../utils/CanonicalUriUtils'
import { MatlabClassdefInfo, MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo, NamedRange } from './FileInfoIndex'
import { classifyMethodAttributes, SourceIndex } from './MatlabSourceRecovery'
import { capturedCode, CdDispatchCall, EvalDispatchCall, RunDispatchCall, TestSelection } from './DynamicDispatchAnalyzer'

type Scope = MatlabFunctionScopeInfo | MatlabGlobalScopeInfo

export function testClass (source: SourceIndex, scope: Scope): MatlabClassdefInfo | null {
    if (!(scope instanceof MatlabFunctionScopeInfo) || !(scope.parentScope instanceof MatlabClassdefInfo)) return null
    const cls = scope.parentScope
    const attrs = classifyMethodAttributes(source, cls, scope.declarationNameId.range.start)
    if (cls.baseClasses.length !== 1 || cls.baseClasses[0].name !== 'matlab.unittest.TestCase' ||
        attrs?.isTest !== true || attrs.isAbstract !== false) return null
    return cls
}

/** Path-based runtests is unrelated to a package function only after
 * binding the selected test classes to the files scanned for references. */
export async function indexedTestSelection (
    selection: TestSelection,
    indexed: ReadonlyMap<string, { codeInfo: MatlabCodeInfo, sourceIndex: SourceIndex | null }>
): Promise<boolean> {
    const file = path.extname(selection.path).toLowerCase() === '.m'
    const folder = file ? path.dirname(selection.path) : selection.path
    if (!file && selection.procedure != null) return false
    let entries
    try {
        entries = await fs.readdir(folder, { withFileTypes: true })
    } catch {
        return false
    }
    let found = false
    for (const entry of entries) {
        if (file && entry.name !== path.basename(selection.path)) continue
        if (entry.isSymbolicLink() || /\.(?:p|mlx|mldatx|mex\w*)$/i.test(entry.name)) return false
        if (!file && entry.isDirectory() && (entry.name.startsWith('@') || entry.name.startsWith('+'))) return false
        if (!entry.isFile() || !/\.m$/i.test(entry.name)) continue
        const unit = indexed.get(canonicalFileKey(path.join(folder, entry.name)))
        const cls = unit?.codeInfo.globalScopeInfo.classScope?.classdefInfo
        if (unit?.sourceIndex == null || cls == null || cls.declarationNameId.name + '.m' !== entry.name ||
            cls.baseClasses.length !== 1 || cls.baseClasses[0].name !== 'matlab.unittest.TestCase') return false
        if (selection.procedure != null) {
            const method = cls.classInfo.functionScopes.get(selection.procedure)?.functionScopeInfo
            if (method == null || testClass(unit.sourceIndex, method) !== cls) return false
        }
        found = true
    }
    return found
}

function bodyOf (source: SourceIndex, scope: MatlabFunctionScopeInfo): string {
    return source.text.slice(source.positionToOffset(scope.range.start), source.positionToOffset(scope.range.end))
}

/** The handle expression itself remains subject to normal reference scanning.
 * Only the test framework invocation is inside the constant evalc string. */
export function capturedErrorHandler (source: SourceIndex, call: EvalDispatchCall): NamedRange | null {
    const cls = testClass(source, call.scope)
    if (cls == null || cls.classInfo.functionScopes.has('verifyError') || !(call.scope instanceof MatlabFunctionScopeInfo)) return null
    const code = capturedCode(call.expression)
    if (code == null) return null
    const invocation = /^\s*(\w+)\.verifyError\(\s*(\w+)\s*,\s*'[A-Za-z]\w*(?::\w+)+'\s*\);\s*$/.exec(code)
    if (invocation == null || call.scope.inputArgs.size !== 1 || !call.scope.inputArgs.has(invocation[1])) return null
    const receiverWholeDefs = call.scope.variables.get(invocation[1])?.definitions.filter(d => d.components.length === 1).length ?? 0
    if (receiverWholeDefs > 1) return null
    const hasNestedDef = (parent: MatlabFunctionScopeInfo, varName: string): boolean => {
        for (const nested of parent.functionScopes.values()) {
            const nestedScope = nested.functionScopeInfo
            if (nestedScope == null) continue
            if (nestedScope.inputArgs.has(varName) || nestedScope.outputArgs.has(varName) || nestedScope.globals.has(varName)) continue
            if (nestedScope.variables.get(varName)?.definitions.some(d => d.components.length === 1) === true) return true
            if (hasNestedDef(nestedScope, varName)) return true
        }
        return false
    }
    if (hasNestedDef(call.scope, invocation[1]) || hasNestedDef(call.scope, invocation[2])) return null
    const variable = call.scope.variables.get(invocation[2])
    if (variable?.definitions.length !== 1 || call.scope.globals.has(invocation[2])) return null
    const def = variable.definitions[0]
    if (def.components.length !== 1 || def.range.start.line >= call.range.start.line) return null
    const offset = source.positionToOffset(def.range.end)
    const expression = source.text.slice(offset, source.positionToOffset(call.range.start))
    const match = /^(\s*=\s*@\(\s*\)\s*)([A-Za-z]\w*)\s*\(/.exec(expression)
    if (match == null) return null
    const handlerName = match[2]
    if (call.scope.variables.has(handlerName) || call.scope.inputArgs.has(handlerName) ||
        call.scope.outputArgs.has(handlerName) || call.scope.globals.has(handlerName) ||
        call.scope.functionScopes.has(handlerName) || cls.classInfo.functionScopes.has(handlerName) ||
        cls.parentScope.functionScopes.has(handlerName)) return null
    const start = offset + match[1].length
    return { name: handlerName, range: source.rangeFromOffsets(start, start + handlerName.length) }
}

/** Recover a project root returned by a static filename helper and a fresh
 * directory carried in one field of a fixture's returned options structure. */
export function fixtureDirectoryVisit (
    source: SourceIndex, file: string, calls: readonly CdDispatchCall[], shadowed?: ReadonlySet<string>
): string | null {
    if (calls.length !== 3) return null
    const [restore, enter, temp] = [...calls].sort((a, b) => a.range.start.line - b.range.start.line)
    const scope = restore.scope
    const cls = testClass(source, scope)
    if (cls == null || !(scope instanceof MatlabFunctionScopeInfo) || enter.scope !== scope || temp.scope !== scope) return null
    if (['pwd', 'tempname', 'mkdir', 'fullfile', 'fileparts', 'mfilename', 'rmfield'].some(n => shadowed?.has(n) === true ||
        scope.variables.has(n) || cls.classInfo.functionScopes.has(n))) return null
    const lines = source.text.split('\n').map(s => s.trim())
    const n = restore.range.start.line
    const saved = /^(\w+)\s*=\s*pwd;$/.exec(lines[n - 1])
    const teardown = /^(\w+)\.addTeardown\(@\(\) cd\((\w+)\)\);$/.exec(lines[n])
    if (saved == null || teardown == null || teardown[2] !== saved[1] || !scope.inputArgs.has(teardown[1])) return null
    const first = /^cd\(fileparts\((\w+)\.(\w+)\('([\w.-]+)'\)\)\)$/.exec(enter.expression)
    const second = /^cd\((\w+)\.(\w+)\)$/.exec(temp.expression)
    if (first == null || first[1] !== cls.declarationNameId.name || second == null || enter.range.start.line !== n + 1) return null
    const helper = cls.classInfo.functionScopes.get(first[2])?.functionScopeInfo
    if (helper == null) return null
    const helperBody = bodyOf(source, helper).trim().split(/\r?\n/).map(s => s.trim())
    const base = /^(\w+)\s*=\s*fileparts\(mfilename\('fullpath'\)\);$/.exec(helperBody[1])
    const up = /^(\w+)\s*=\s*fileparts\(fileparts\((\w+)\)\);$/.exec(helperBody[2])
    const parts = /^(\w+)\s*=\s*regexp\((\w+),\s*'\[\\\\\/\]',\s*'split'\);$/.exec(helperBody[3])
    const result = /^(\w+)\s*=\s*fullfile\((\w+),\s*(\w+)\{:\}\);$/.exec(helperBody[4])
    if (helperBody.length !== 6 || base == null || up == null || parts == null || result == null ||
        up[2] !== base[1] || !helper.inputArgs.has(parts[2]) || !helper.outputArgs.has(result[1]) ||
        result[2] !== up[1] || result[3] !== parts[1]) return null

    const [, options, field] = second
    const init = /^\[([\w, ]+)\]\s*=\s*(\w+)\.(\w+)\(\);$/.exec(lines[n - 3])
    const strip = /^(\w+) = rmfield\((\w+), \{('[\w]+'(?:,\s*'\w+')*)\}\);$/.exec(lines[n - 2])
    if (init == null || init[2] !== teardown[1] || strip == null || strip[1] !== options || strip[2] !== options ||
        strip[3].includes("'" + field + "'")) return null
    const index = init[1].split(',').map(s => s.trim()).indexOf(options)
    const factory = cls.classInfo.functionScopes.get(init[3])?.functionScopeInfo
    if (index < 0 || factory == null) return null
    const output = [...factory.outputArgs][index]
    if (output == null) return null
    const body = bodyOf(source, factory).replace(/\.\.\.[ \t]*\r?\n/g, ' ')
    const fresh = /^\s*(\w+)\s*=\s*tempname\(\);\s*mkdir\(\1\);/m.exec(body)
    if (fresh == null || factory.variables.get(fresh[1])?.definitions.length !== 1) return null
    const assignment = new RegExp('^\\s*' + output + "\\s*=\\s*struct\\(\\s*'" + field + "'\\s*,\\s*" + fresh[1] + '\\s*[,)]', 'm')
    // MATLAB records the output in the signature and again at its assignment.
    const writes = factory.variables.get(output)?.definitions.filter(d => d.range.start.line > factory.declarationNameId.range.start.line)
    if (!assignment.test(body) || writes?.length !== 1 || writes[0].components.length !== 1) return null
    const between = lines.slice(n + 2, temp.range.start.line)
    if (between.some(line => !/^\w+\.\w+\s*=\s*"\w+";$|^\w+\s*=\s*\w+(?:\.\w+)+\([\w, ]+\);$/.test(line) ||
        new RegExp('^' + options + '\\b').test(line))) return null
    return path.resolve(path.dirname(file), '..', '..')
}

/** Resolve a scalar root supplied to an isolated MATLAB batch entry point.
 * Without a binding for this exact worker and input the run remains dynamic. */
export function boundStartup (
    source: SourceIndex, uri: string, call: RunDispatchCall, bindings: string | undefined, shadowed?: ReadonlySet<string>
): { file: string, independent: boolean } | null {
    const scope = call.scope
    if (bindings == null || !(scope instanceof MatlabFunctionScopeInfo) ||
        !(scope.parentScope instanceof MatlabGlobalScopeInfo) || call.resolvedPath != null) return null
    const parent = scope.parentScope
    const file = tryGetNormalizedFsPath(uri)
    const match = /^run\(fullfile\((\w+)\s*,\s*'(\w+)'\s*,\s*'startup\.m'\)\)$/.exec(call.expression)
    if (file == null || match == null || path.basename(file, '.m') !== scope.declarationNameId.name ||
        !scope.inputArgs.has(match[1]) || ['string', 'fullfile', 'restoredefaultpath'].some(n =>
        shadowed?.has(n) === true || scope.variables.has(n) || parent.functionScopes.has(n))) return null
    const profile: { worker: string, inputs: Record<string, string>, independentInput?: string } = JSON.parse(bindings)
    if (canonicalFileKey(profile.worker) !== canonicalFileKey(file)) return null
    const root = profile.inputs[match[1]]
    if (root == null || !path.isAbsolute(root)) return null
    const prefix = source.text.slice(source.positionToOffset(scope.range.start), source.positionToOffset(call.range.start))
    const writes = [...prefix.matchAll(new RegExp('\\b' + match[1] + '\\s*=(?!=)', 'g'))]
    if (writes.length !== 1 || !prefix.slice(writes[0].index).startsWith(match[1] + ' = string(' + match[1] + ');') ||
        !/^\s*restoredefaultpath;\s*$/m.test(prefix)) return null
    return { file: path.join(root, match[2], 'startup.m'), independent: profile.independentInput === match[1] }
}

/** An external startup is admissible only for a separate batch process.
 * Accept only local path construction, version/directory guards and a final
 * addpath of the constructed directories. Never execute the external file. */
export async function independentStartup (file: string, target: string | readonly string[]): Promise<boolean> {
    const names = typeof target === 'string' ? [target] : target
    try {
        const lines = (await fs.readFile(file, 'utf8')).replace(/\.\.\.[ \t]*\r?\n/g, ' ').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        const self = /^(\w+) = mfilename\('fullpath'\);$/.exec(lines[0])
        const base = /^(\w+) = fileparts\((\w+)\);$/.exec(lines[1])
        if (self == null || base == null || base[2] !== self[1]) return false
        const dirs = new Map<string, string>()
        for (let i = 2; i < lines.length - 1; i++) {
            const folder = /^(\w+) = fullfile\((\w+), '(\w+)'\);$/.exec(lines[i])
            if (folder != null && folder[2] === base[1]) {
                dirs.set(folder[1], path.join(path.dirname(file), folder[3]))
                continue
            }
            const guard = /^if ~isfolder\((\w+)\)$/.exec(lines[i])
            if (!(guard != null && dirs.has(guard[1])) && !/^if verLessThan\('matlab', '[0-9.]+'\)$/.test(lines[i])) return false
            const error = /^error\('[\w:]+',\s*'[^']*'(?:,\s*(\w+))?\);$/.exec(lines[i + 1])
            if (error == null || (error[1] != null && !dirs.has(error[1])) || lines[i + 2] !== 'end') return false
            i += 2
        }
        const add = /^addpath\(([\w, ]+)\);$/.exec(lines[lines.length - 1])
        if (add == null || names.some(t => lines.some(s => new RegExp('\\b' + t + '\\b', 'i').test(s)))) return false
        for (const name of add[1].split(',').map(n => n.trim())) {
            const dir = dirs.get(name)
            if (dir == null || !(await fs.stat(dir)).isDirectory()) return false
        }
        return true
    } catch {
        return false
    }
}
