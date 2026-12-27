// Copyright 2026 The MathWorks, Inc.

import { FieldCallAnalysis } from './FieldCallAnalysis'
import { someFieldExprChild, someFieldStmtChild } from './FieldControlFlow'
import type { BoundScopeFieldIR, FieldExpr, FieldStmt, FileFieldPathIR } from './FieldIR'
import { collectLhsRootVar, collectWrittenVarsInStmts, isTrackableLocalVar } from './FieldPathExtractor'
import { classifyMethodAttributes, classifyPropertyAttributes } from './MatlabSourceRecovery'
import { eachStatement, MemoizedValue, requestMember } from './MemoizedValue'
import { exactSearch, PersistentCellFlow, Transfer } from './PersistentCellFlow'

type Scope = BoundScopeFieldIR
type Assignment = Extract<FieldStmt, { kind: 'assign' }>
type Flow = Pick<PersistentCellFlow, 'bind'>

function compact (expr?: FieldExpr): string {
    if (expr?.kind === 'var') return expr.name
    return expr != null && 'rawText' in expr ? expr.rawText.replace(/\s/g, '') : ''
}

/** Identify the persistent instance by its resolved factory and constructor.
 * A method name alone cannot establish shared state. */
function singleton (factory: Scope, className: string): boolean {
    const [guard, output] = factory.statements
    if (!factory.isStaticMethod || factory.statements.length !== 2 || guard.kind !== 'branch' ||
        guard.branches.length !== 1 || output.kind !== 'assign' || output.lhs.kind !== 'var' ||
        output.lhs.name !== factory.outputParams[0] || output.rhs.kind !== 'var') return false
    const name = output.rhs.name
    const { condExpr, body } = guard.branches[0]
    const init = body[0]
    const condition = compact(condExpr)
    return factory.persistentVars.has(name) && (condition === 'isempty(' + name + ')' ||
        condition === 'isempty(' + name + ')||~isvalid(' + name + ')') &&
        body.length === 1 && init.kind === 'assign' && init.lhs.kind === 'var' && init.lhs.name === name &&
        init.rhs.kind === 'call' && init.rhs.calleeName === className && init.rhs.args.length === 0
}

interface Lookup {
    readonly method: Scope
    readonly factory: Scope
    readonly object: string
    readonly key: string
    readonly store: string
    readonly bucket: string
    readonly load: Assignment
    readonly keys: string
    readonly tuple: string
    readonly index: string
    readonly guard: Extract<FieldStmt, { kind: 'branch' }>
}

function lookup (calls: FieldCallAnalysis, method: Scope, byNamespace = false): Lookup | undefined {
    const [owner, ns] = method.statements
    const [namespace, tuple] = method.inputParams
    if (!method.isStaticMethod || method.hasSelfWorkspaceMutation || method.hasCallerWorkspaceMutation || namespace == null || tuple == null ||
        owner?.kind !== 'assign' || owner.lhs.kind !== 'var' || owner.rhs.kind !== 'call' || owner.rhs.args.length !== 0 ||
        ns?.kind !== 'assign' || ns.lhs.kind !== 'var' || ns.rhs.kind !== 'call' || ns.rhs.calleeName !== 'char' ||
        ns.rhs.args[0]?.kind !== 'var' || ns.rhs.args[0].name !== namespace) return
    const factory = calls.getBound(method, owner.rhs.calleeName)
    if (typeof factory !== 'object' || factory.fileKey !== method.fileKey) return
    const object = owner.lhs.name
    const key = ns.lhs.name
    const changed = new Set<string>()
    collectWrittenVarsInStmts(method.statements.slice(2), changed)
    if (method.inputParams.some(p => p != null && changed.has(p)) || changed.has(key)) return
    for (const [i, load] of method.statements.entries()) {
        if (load.kind !== 'assign' || load.lhs.kind !== 'var' || load.rhs.kind !== 'dynamic_field' ||
            load.rhs.base.kind !== 'dotted_access' || load.rhs.base.rootName !== object || load.rhs.base.path.length !== 1 ||
            load.rhs.keyExpr.kind !== 'var' || load.rhs.keyExpr.name !== key) continue
        const bucket = load.lhs.name
        const store = load.rhs.base.path[0]
        for (const [j, s] of method.statements.entries()) {
            if (j <= i || s.kind !== 'assign' || s.lhs.kind !== 'var' || s.rhs.kind !== 'call') continue
            const [list, query] = s.rhs.args
            if (list?.kind !== 'dotted_access' || list.rootName !== bucket || list.path.length !== 1 ||
                query?.kind !== 'var' || query.name !== tuple || (!byNamespace && !exactSearch(calls, method, s.rhs.calleeName))) continue
            const index = s.lhs.name
            const guard = method.statements[j + 1]
            if (guard?.kind !== 'branch' || guard.branchKind !== 'if' || compact(guard.branches[0]?.condExpr) !== index + '>0') return
            return { method, factory, object, key, store, bucket, load, keys: list.path[0], tuple, index, guard }
        }
    }
}

/** The success branch must read the slot selected by the exact search.
 * No other return can set the success flag. */
function hitMember (read: Lookup): string | undefined {
    const [flag, value] = read.method.outputParams
    const success = read.guard.branches[0].body
    const load = success[0]
    const hit = success[success.length - 2]
    if (flag == null || value == null || success[success.length - 1]?.kind !== 'return' || load?.kind !== 'assign' ||
        load.lhs.kind !== 'var' || load.lhs.name !== value || load.rhs.kind !== 'indexed_access' ||
        load.rhs.base.kind !== 'dotted_access' || load.rhs.base.rootName !== read.bucket ||
        load.rhs.base.path.length !== 1 || load.rhs.indexKind !== 'brace' || load.rhs.indexExprs.length !== 1 ||
        compact(load.rhs.indexExprs[0]) !== read.index || load.rhs.trailingSegments.length !== 0 ||
        hit?.kind !== 'assign' || hit.lhs.kind !== 'var' || hit.lhs.name !== flag ||
        hit.rhs.kind !== 'literal' || hit.rhs.logicalValue !== true) return
    let valid = true
    eachStatement(read.method.statements, s => {
        if (s.kind !== 'assign' || s === hit || s === load) return
        const root = collectLhsRootVar(s.lhs)
        if (root === flag && (s.rhs.kind !== 'literal' || s.rhs.logicalValue !== false)) valid = false
        if (root === value && success.includes(s)) valid = false
    })
    if (valid) return load.rhs.base.path[0]
}

/** Verify that each store update preserves the pairing. Only the put
 * argument can replace a payload or populate a newly appended key. */
function paired (info: Lookup, memo: MemoizedValue, values: string, writing: boolean): boolean {
    const { method, bucket, store, keys, guard, object } = info
    const payload = method.inputParams[2]
    const entries = new Map<Assignment, readonly FieldStmt[]>()
    eachStatement(method.statements, (s, block) => { if (s.kind === 'assign') entries.set(s, block) })
    let initialized = false
    let appended = false
    let published = false
    let appendKey = false
    for (const [stmt, block] of entries) {
        if (stmt === method.statements[0] || stmt === info.load) continue
        const { lhs, rhs } = stmt
        const root = collectLhsRootVar(lhs)
        if (root === object) {
            if (lhs.kind !== 'dynamic_field' || lhs.staticPrefix.join('.') !== store ||
                compact(lhs.keyExpr) !== info.key || lhs.trailingStatic.length !== 0 || lhs.hasTrailingDynamicOrIndex === true) return false
            if (rhs.kind === 'call' && memo.emptyBucket(method, rhs, keys, values)) initialized = true
            else if (rhs.kind !== 'var' || rhs.name !== bucket) return false
            else if (method.statements.indexOf(stmt) > method.statements.indexOf(guard)) published = true
        } else if (root === bucket) {
            if (lhs.kind === 'var') {
                if (rhs.kind !== 'call') return false
                if (memo.emptyBucket(method, rhs, keys, values)) initialized = true
                else if (rhs.args[0]?.kind !== 'var' || rhs.args[0].name !== bucket ||
                    !memo.permutesTogether(method, rhs, keys, values)) return false
            } else if (lhs.kind === 'indexed') {
                const member = lhs.staticPrefix[0]
                if (member !== keys && member !== values) continue
                if (!writing || lhs.staticPrefix.length !== 1 || lhs.trailingStatic.length > 0 ||
                    lhs.hasTrailingDynamic || lhs.indexExprs.length !== 1) return false
                const slot = lhs.indexExprs[0]
                if (lhs.indexKind === 'paren') {
                    if (slot.kind !== 'literal' || slot.numericValue !== 1 || compact(rhs) !== '[]') return false
                    const other = member === keys ? values : keys
                    if (!block.some(e => e.kind === 'assign' && e.lhs.kind === 'indexed' && e.lhs.rootName === bucket &&
                        e.lhs.staticPrefix[0] === other && e.lhs.indexKind === 'paren')) return false
                } else if (compact(slot) === 'end+1' && block === guard.branches[1]?.body) {
                    if (member === keys && compact(rhs) === info.tuple && !appendKey) appendKey = true
                    else if (member === values && compact(rhs) === payload && !appended) appended = true
                    else return false
                } else if (member !== values || compact(rhs) !== payload ||
                    compact(slot) !== info.index || block !== guard.branches[0].body) return false
            } else if (lhs.kind !== 'dotted' || [keys, values].includes(lhs.path[0])) return false
        }
    }
    return initialized && published && (!writing || (appended && appendKey))
}

/** For a single publisher per namespace the key comparison is immaterial.
 * Check the slot contents independently of which slot the search selects.
 * Do not use this proof for key-specific transfers. */
function requestStorage (read: Lookup, put: Scope, values: string, calls: FieldCallAnalysis, memo: MemoizedValue): boolean {
    const [owner, name] = put.statements
    const [request] = put.inputParams
    if (!put.isStaticMethod || put.hasSelfWorkspaceMutation || put.hasCallerWorkspaceMutation || request == null || put.inputParams.length !== 1 ||
        owner?.kind !== 'assign' || owner.lhs.kind !== 'var' || owner.rhs.kind !== 'call' ||
        calls.getBound(put, owner.rhs.calleeName) !== read.factory || owner.rhs.args.length !== 0 ||
        name?.kind !== 'assign' || name.lhs.kind !== 'var' || name.rhs.kind !== 'call' || name.rhs.calleeName !== 'char' ||
        compact(name.rhs.args[0]) !== request + '.namespace') return false
    const object = owner.lhs.name
    const key = name.lhs.name
    const { keys, store } = read
    const load = put.statements.find((s): s is Assignment => s.kind === 'assign' &&
        s.rhs.kind === 'dynamic_field' && s.rhs.base.kind === 'dotted_access' && s.rhs.base.rootName === object &&
        s.rhs.base.path.join('.') === store && compact(s.rhs.keyExpr) === key)
    if (load?.lhs.kind !== 'var') return false
    const bucket = load.lhs.name
    let valid = true
    let initialized = false
    let updated = false
    let published = false
    eachStatement(put.statements.slice(2), stmt => {
        if (stmt.kind === 'multi_assign') valid = false
        if (stmt.kind !== 'assign' || stmt === load) return
        const { lhs, rhs } = stmt
        const root = collectLhsRootVar(lhs)
        if (root === request || root === key) valid = false
        if (root === object) {
            if (lhs.kind !== 'dynamic_field' || lhs.staticPrefix.join('.') !== store || compact(lhs.keyExpr) !== key ||
                lhs.trailingStatic.length !== 0 || lhs.hasTrailingDynamicOrIndex === true) valid = false
            else if (rhs.kind === 'call' && memo.emptyBucket(put, rhs, keys, values)) initialized = true
            else if (rhs.kind !== 'var' || rhs.name !== bucket) valid = false
            else if (updated && put.statements.includes(stmt)) published = true
        } else if (root === bucket) {
            if (lhs.kind === 'dotted' && ![keys, values].includes(lhs.path[0])) return
            if (lhs.kind !== 'var' || rhs.kind !== 'call' || rhs.args.length !== 1 || !put.statements.includes(stmt) ||
                put.statements.indexOf(stmt) <= put.statements.indexOf(load)) { valid = false; return }
            const op = rhs.args[0]
            const fn = calls.getBound(put, rhs.calleeName)
            if (compact(requestMember(op, 'bucket')) !== bucket || compact(requestMember(op, 'value')) !== request + '.value' ||
                compact(requestMember(op, 'keyTuple')) !== request + '.keyTuple' || typeof fn !== 'object' ||
                fn.fileKey !== put.fileKey || !updatesPayload(fn, memo, keys, values)) valid = false
            updated = true
        }
    })
    eachStatement(read.method.statements, stmt => {
        if (stmt.kind === 'multi_assign') valid = false
        if (stmt.kind === 'assign' && collectLhsRootVar(stmt.lhs) === read.method.outputParams[1] &&
            stmt !== read.guard.branches[0].body[0] && compact(stmt.rhs) !== '[]') valid = false
    })
    return initialized && updated && published && valid
}

function updatesPayload (fn: Scope, memo: MemoizedValue, keys: string, values: string): boolean {
    const [request] = fn.inputParams
    const [bucket] = fn.outputParams
    const [init] = fn.statements
    if (request == null || bucket == null || fn.hasSelfWorkspaceMutation || fn.hasCallerWorkspaceMutation ||
        init?.kind !== 'assign' || init.lhs.kind !== 'var' || init.lhs.name !== bucket ||
        compact(init.rhs) !== request + '.bucket') return false
    let valid = true
    let appended = false
    eachStatement(fn.statements.slice(1), stmt => {
        if (stmt.kind === 'multi_assign') valid = false
        if (stmt.kind !== 'assign') return
        const { lhs, rhs } = stmt
        const root = collectLhsRootVar(lhs)
        if (root === request) valid = false
        if (root !== bucket) return
        if (lhs.kind === 'var') {
            if (rhs.kind !== 'call' || compact(rhs.args[0]) !== bucket || !memo.permutesTogether(fn, rhs, keys, values)) valid = false
        } else if (lhs.kind === 'indexed') {
            if (lhs.staticPrefix.length !== 0 && lhs.staticPrefix[0] !== values) return
            if (lhs.staticPrefix.length !== 1 || lhs.hasTrailingDynamic || lhs.trailingStatic.length !== 0 ||
                lhs.indexExprs.length !== 1) valid = false
            else if (lhs.indexKind === 'paren') {
                if (compact(rhs) !== '[]') valid = false
            } else if (compact(rhs) !== request + '.value') valid = false
            else if (compact(lhs.indexExprs[0]) === 'end+1') appended = true
        } else if (lhs.kind !== 'dotted' || lhs.path[0] === values) valid = false
    })
    return valid && appended
}

/** A saved store may be replayed without adding new keys or payloads. Prove
 * both accessors against the same factory and every restore at its capture site. */
function restoresOwnSnapshot (method: Scope, read: Lookup, calls: FieldCallAnalysis): boolean {
    function storeAccess (scope: Scope): Assignment | undefined {
        const [owner, access] = scope.statements
        if (!scope.isStaticMethod || scope.statements.length !== 2 || owner.kind !== 'assign' ||
            owner.lhs.kind !== 'var' || owner.rhs.kind !== 'call' || owner.rhs.args.length !== 0 ||
            calls.getBound(scope, owner.rhs.calleeName) !== read.factory || access.kind !== 'assign') return
        const member = access.lhs.kind === 'dotted' ? access.lhs : access.rhs
        if ((member.kind === 'dotted' || member.kind === 'dotted_access') &&
            member.rootName === owner.lhs.name && member.path.join('.') === read.store) return access
    }
    const write = storeAccess(method)
    if (write?.lhs.kind !== 'dotted' || write.rhs.kind !== 'var' ||
        method.inputParams.length !== 1 || write.rhs.name !== method.inputParams[0]) return false

    // A file-local cleanup helper may receive a saved state record on
    // both normal and exceptional exits. Check every call to that helper.
    function savedMember (helper: Scope, arg: FieldExpr): boolean {
        if (helper.isPrimaryFunction || helper.isClassMethod || helper.hasSelfWorkspaceMutation || helper.hasCallerWorkspaceMutation ||
            arg.kind !== 'dotted_access' || arg.path.length !== 1 || helper.inputParams[0] !== arg.rootName ||
            !unchanged(helper, arg.rootName, helper.statements)) return false
        let seen = false
        for (const parent of calls.boundScopes.values()) {
            if (parent.fileKey !== helper.fileKey) continue
            let valid = true
            eachStatement(parent.statements, stmt => {
                const inspect = (expr: FieldExpr): boolean => {
                    if (expr.kind !== 'call' || calls.getBound(parent, expr.calleeName) !== helper) return someFieldExprChild(expr, inspect)
                    seen = true
                    const state = expr.args[0]
                    if (state?.kind !== 'var' || stmt.kind !== 'expr' || stmt.expr !== expr) return true
                    const save = parent.statements.find(s => s.kind === 'assign' && s.lhs.kind === 'var' && s.lhs.name === state.name)
                    if (save?.kind !== 'assign' || save.rhs.kind !== 'call' || save.rhs.args.length !== 0 ||
                        save.range.start.line >= stmt.range.start.line ||
                        !unchanged(parent, state.name, parent.statements.filter(s => s !== save))) return true
                    const init = calls.getBound(parent, save.rhs.calleeName)
                    if (typeof init !== 'object' || init.fileKey !== parent.fileKey || init.outputParams[0] == null) return true
                    const capture = init.statements.find(s => s.kind === 'assign' && s.lhs.kind === 'dotted' &&
                        s.lhs.rootName === init.outputParams[0] && s.lhs.path.join('.') === arg.path[0])
                    if (capture?.kind !== 'assign' || capture.rhs.kind !== 'call' || capture.rhs.args.length !== 0 ||
                        !unchanged(init, init.outputParams[0], init.statements.slice(init.statements.indexOf(capture) + 1))) return true
                    const getter = calls.getBound(init, capture.rhs.calleeName)
                    if (typeof getter !== 'object' || getter.fileKey !== method.fileKey) return true
                    const load = storeAccess(getter)
                    return load?.lhs.kind !== 'var' || load.lhs.name !== getter.outputParams[0] || load.rhs.kind !== 'dotted_access'
                }
                if (someFieldStmtChild(stmt, { onExpr: inspect, onBlock: () => false, includeStructMergeFallback: false })) valid = false
            })
            if (!valid) return false
        }
        return seen
    }
    function unchanged (scope: Scope, name: string, statements: readonly FieldStmt[]): boolean {
        const writes = new Set<string>()
        collectWrittenVarsInStmts(statements, writes)
        return !scope.hasSelfWorkspaceMutation && !scope.hasCallerWorkspaceMutation && isTrackableLocalVar(scope, name) && !writes.has(name)
    }

    let found = false
    for (const caller of calls.boundScopes.values()) {
        let invalid = false
        eachStatement(caller.statements, (stmt, block) => {
            const inspect = (expr: FieldExpr): boolean => {
                if (expr.kind !== 'call' || calls.getBound(caller, expr.calleeName) !== method) return someFieldExprChild(expr, inspect)
                found = true
                if (expr.args.length === 1 && expr.args[0].kind === 'dotted_access') return !savedMember(caller, expr.args[0])
                const save = block[block.indexOf(stmt) - 1]
                if (caller.hasSelfWorkspaceMutation || caller.hasCallerWorkspaceMutation || save?.kind !== 'assign' || save.lhs.kind !== 'var' ||
                    save.rhs.kind !== 'call' || save.rhs.args.length !== 0 || !isTrackableLocalVar(caller, save.lhs.name) ||
                    stmt.kind !== 'assign' || stmt.rhs.kind !== 'call' || stmt.rhs.calleeName !== 'onCleanup' ||
                    calls.isBuiltinShadowedInWorkspace(caller, 'onCleanup')) return true
                const callback = stmt.rhs.args[0]
                const getter = calls.getBound(caller, save.rhs.calleeName)
                if (callback?.kind !== 'anonymous_func' || callback.params.length !== 0 || callback.bodyExpr !== expr ||
                    expr.args.length !== 1 || expr.args[0].kind !== 'var' || expr.args[0].name !== save.lhs.name ||
                    typeof getter !== 'object' || getter.fileKey !== method.fileKey || getter.inputParams.length !== 0) return true
                const load = storeAccess(getter)
                return load?.lhs.kind !== 'var' || load.lhs.name !== getter.outputParams[0] || load.rhs.kind !== 'dotted_access'
            }
            if (someFieldStmtChild(stmt, { onExpr: inspect, onBlock: () => false, includeStructMergeFallback: false })) invalid = true
        })
        if (invalid) return false
    }
    return found
}

function isFallbackHeaderStrictlyPrivate (
    sourceIndex: FileFieldPathIR['sourceIndex'],
    classStartLine: number,
    memberLine: number,
    blockKeyword: 'properties' | 'methods'
): boolean {
    const headerPattern = new RegExp(`^\\s*${blockKeyword}\\b(.*)$`)
    const otherBlockPattern = /^\s*(?:properties|methods|events|enumeration)\b/
    for (let line = memberLine - 1; line >= classStartLine; line--) {
        const text = sourceIndex.lineText(line).replace(/%.*$/, '')
        const match = headerPattern.exec(text)
        if (match != null) {
            const attrMatch = /\(([^)]*)\)/.exec(match[1])
            if (attrMatch == null) return false
            const attrs = attrMatch[1]
            const accessMatch = /(?:^|,)\s*Access\s*=\s*([^,]+)/i.exec(attrs)
            const getMatch = /(?:^|,)\s*GetAccess\s*=\s*([^,]+)/i.exec(attrs)
            const setMatch = /(?:^|,)\s*SetAccess\s*=\s*([^,]+)/i.exec(attrs)
            const isPrivate = (v: string | undefined): boolean => v != null && v.trim().toLowerCase() === 'private'
            if (accessMatch != null) {
                if (!isPrivate(accessMatch[1])) return false
                if (getMatch != null && !isPrivate(getMatch[1])) return false
                if (setMatch != null && !isPrivate(setMatch[1])) return false
                return true
            }
            return blockKeyword === 'properties' && isPrivate(getMatch?.[1]) && isPrivate(setMatch?.[1])
        }
        if (otherBlockPattern.test(text)) return false
    }
    return false
}

export function registerSingletonCells (file: FileFieldPathIR, calls: FieldCallAnalysis, memo: MemoizedValue, flows: Map<string, Flow>, factories: Set<string>): void {
    const cls = file.codeInfo.globalScopeInfo.classScope
    if (cls?.classdefInfo?.baseClasses.some(base => base.name === 'handle') !== true) return
    const methods = file.scopes.filter(s => s.isClassMethod).map(s => calls.boundScopes.get(s.scopeKey)).filter((s): s is Scope => s != null)
    const get = methods.find(m => m.shortName === 'get') ?? methods.find(m => m.shortName === 'lookup')
    const put = methods.find(m => m.shortName === 'put')
    if (get == null || put == null) return
    const request = put.inputParams.length === 1
    const read = lookup(calls, get, request)
    if (read == null || !singleton(read.factory, get.qualifiedName.split('/')[0])) return
    const property = cls.properties.get(read.store)
    const factoryFnInfo = cls.functionScopes.get(read.factory.shortName)
    const factoryDeclRange = factoryFnInfo?.prototypeDeclaration?.declarationNameId.range ??
        factoryFnInfo?.functionScopeInfo?.declarationNameId.range
    if (property == null || property.isPublic || factoryFnInfo?.isPublic !== false || cls.classdefInfo == null || factoryDeclRange == null) return
    const propPrivate = cls.classdefInfo.propertiesBlocks.length > 0
        ? classifyPropertyAttributes(file.sourceIndex, cls.classdefInfo, property).isStrictlyPrivateAccess === true
        : isFallbackHeaderStrictlyPrivate(file.sourceIndex, cls.classdefInfo.range.start.line, property.range.start.line, 'properties')
    const factoryPrivate = cls.classdefInfo.methodsBlocks.length > 0
        ? classifyMethodAttributes(file.sourceIndex, cls.classdefInfo, factoryDeclRange.start)?.isStrictlyPrivateAccess === true
        : isFallbackHeaderStrictlyPrivate(file.sourceIndex, cls.classdefInfo.range.start.line, factoryDeclRange.start.line, 'methods')
    if (!propPrivate || !factoryPrivate) return
    const declaration = file.sourceIndex.lineText(property.range.start.line).slice(property.range.end.character)
    if (!/^\s*(?:struct\s*)?=\s*struct\s*\(\s*\)\s*;?\s*(?:%.*)?$/.test(declaration)) return
    const values = hitMember(read)
    if (values == null || values === read.keys || !paired(read, memo, values, false)) return
    if (request) {
        if (!requestStorage(read, put, values, calls, memo)) return
    } else {
        const write = lookup(calls, put)
        if (write == null || read.factory !== write.factory || read.store !== write.store ||
            read.keys !== write.keys || !paired(write, memo, values, true)) return
    }
    for (const method of methods) {
        if (method === get || method === put) continue
        if (method.hasSelfWorkspaceMutation) return
        let mutates = false
        let unsafeEscape = false
        const receiverName = !method.isStaticMethod ? method.inputParams[0] : undefined
        const factoryName = read.factory.shortName
        eachStatement(method.statements, s => {
            if (s.kind === 'bare_load') {
                unsafeEscape = true
                return
            }
            if (s.kind === 'multi_assign') {
                for (const lhs of s.targets) {
                    if (lhs == null) continue
                    if ((lhs.kind === 'dynamic_field' || lhs.kind === 'indexed') && lhs.staticPrefix[0] === read.store) mutates = true
                    if (lhs.kind === 'dotted' && lhs.path[0] === read.store) mutates = true
                }
            }
            if (s.kind === 'assign') {
                const lhs = s.lhs
                if ((lhs.kind === 'dynamic_field' || lhs.kind === 'indexed') && lhs.staticPrefix[0] === read.store) mutates = true
                if (lhs.kind === 'dotted' && lhs.path[0] === read.store && s.rhs.kind !== 'rmfield' &&
                    !(s.rhs.kind === 'struct_literal' && s.rhs.operands.length === 0)) mutates = true
            }
            if (receiverName != null) {
                const checkHandleEscape = (e: FieldExpr): boolean => {
                    if (e.kind === 'call') {
                        const callee = calls.getBound(method, e.calleeName)
                        if (callee !== read.factory && e.args.some(a => a.kind === 'var' && a.name === receiverName)) {
                            unsafeEscape = true
                            return true
                        }
                    } else if (e.kind === 'indexed_access' && e.indexKind === 'paren') {
                        if (e.indexExprs.some(a => a.kind === 'var' && a.name === receiverName)) {
                            unsafeEscape = true
                            return true
                        }
                    }
                    return someFieldExprChild(e, checkHandleEscape)
                }
                someFieldStmtChild(s, { onExpr: checkHandleEscape, onBlock: () => false, includeStructMergeFallback: false })
            }
            if (method.shortName !== factoryName) {
                const checkFactoryEscape = (e: FieldExpr): boolean => {
                    if (e.kind === 'call' && calls.getBound(method, e.calleeName) === read.factory) {
                        if (s.kind !== 'assign' || s.rhs !== e) {
                            unsafeEscape = true
                            return true
                        }
                    }
                    return someFieldExprChild(e, checkFactoryEscape)
                }
                someFieldStmtChild(s, { onExpr: checkFactoryEscape, onBlock: () => false, includeStructMergeFallback: false })
            }
        })
        if (unsafeEscape) return
        if (mutates && !restoresOwnSnapshot(method, read, calls)) return
    }
    factories.add(read.factory.scopeKey)
    if (request) {
        memo.registerClients(get, put, {
            selector: null,
            read: get.shortName,
            write: put.shortName,
            namespace: 0,
            key: 1,
            payload: 0,
            request: { namespace: 'namespace', key: 'keyTuple', payload: 'value' },
            store: read.store,
            keys: read.keys,
            values
        })
        return
    }
    const member = read.store + '.' + values
    for (const method of [get, put]) {
        const transfer: Transfer = {
            action: method.shortName,
            member,
            namespace: 0,
            keySlot: 1,
            keyMember: read.keys,
            direction: method === get ? 'output' : 'input',
            index: method === get ? 1 : 2
        }
        flows.set(method.scopeKey, {
            bind (args, facts, link) {
                const names = facts.get(args[0])
                if (names?.length === 1) link(read.factory.scopeKey + '::' + member + '::' + names[0], transfer, facts.tuples.get(args[1]))
            }
        })
    }
    memo.registerClients(get, put, {
        selector: null,
        read: get.shortName,
        write: put.shortName,
        namespace: 0,
        key: 1,
        payload: 2,
        store: read.store,
        keys: read.keys,
        values
    })
}
