// Copyright 2026 The MathWorks, Inc.

import { Range } from 'vscode-languageserver'
import { MatlabFunctionInfo, MatlabFunctionScopeInfo } from '../indexing/FileInfoIndex'
import type { TargetDescriptor } from '../indexing/ReferenceTarget'
import { parsePersistentDeclarations, SourceIndex } from '../indexing/MatlabSourceRecovery'
import * as FileNameUtils from '../utils/FileNameUtils'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import type { RenameValidationInput, RenameValidationOutcome } from './RenameValidation'
import {
    LexicalBindingKind,
    ValidatorScopeContext,
    collectValidatorScopes,
    findEnclosingValidatorScope,
    collectOwnScopeBoundVariables,
    resolveScopeVariableBindings,
    hasDirectNestedFunction,
    bindingConflictMessage,
    collectUneditedBareReferencesInScope
} from './RenameScopes'
import { RenameConflicts } from './RenameConflicts'

type LocalTarget = Extract<TargetDescriptor, { kind: 'local_file' }>

export function validateLocalRename (input: RenameValidationInput<LocalTarget>): RenameValidationOutcome {
    const { target, targetUri, targetPosition, oldName, newName, edits, fileInfoIndex, documentManager } = input
    const conflicts = new RenameConflicts()
    const entry = fileInfoIndex.getEntry(targetUri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    const sourceIndex = SourceIndex.forOpenDocumentUri(targetUri, fileInfoIndex, documentManager)
    if (entry == null || codeInfo == null || sourceIndex == null) {
        return {
            ok: false,
            status: 'partial',
            reason: `Source code for "${targetUri}" is unavailable for local rename validation.`
        }
    }
    const scopes = collectValidatorScopes(codeInfo, sourceIndex)
    const enclosingCtx = findEnclosingValidatorScope(scopes, targetPosition)
    const targetFileEdits = edits.getFile(canonicalFileKey(targetUri))?.edits ?? []

    const affectedScopes: ValidatorScopeContext[] = []
    if (target.localSubtype === 'local_function') {
        affectedScopes.push(...scopes)
    } else if (target.localSubtype === 'nested_function') {
        const declPos = target.localDeclarations[0]?.range.start ?? targetPosition
        const declCtx = findEnclosingValidatorScope(scopes, declPos)
        if (declCtx.scope instanceof MatlabFunctionScopeInfo) {
            const ownerScope = declCtx.scope.parentScope instanceof MatlabFunctionScopeInfo
                ? declCtx.scope.parentScope
                : declCtx.scope
            for (const ctx of scopes) {
                if (ctx.scope === ownerScope || ctx.parentFunctionScopes.includes(ownerScope)) {
                    affectedScopes.push(ctx)
                }
            }
        } else {
            affectedScopes.push(declCtx)
        }
    } else if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
        // Variable target: find owning function scope (walking up for nested_shared_var,
        // stopping immediately when a scope declares its own parameter or persistent binding).
        let ownerScope: MatlabFunctionScopeInfo = enclosingCtx.scope
        const ownPersistents = parsePersistentDeclarations(sourceIndex, enclosingCtx.scope)
        const ownShadows =
            enclosingCtx.scope.inputArgs.has(oldName) ||
            enclosingCtx.scope.outputArgs.has(oldName) ||
            ownPersistents.has(oldName)
        if (!ownShadows) {
            for (let idx = enclosingCtx.parentFunctionScopes.length - 1; idx >= 0; idx--) {
                const parent = enclosingCtx.parentFunctionScopes[idx]
                const parentPersistents = parsePersistentDeclarations(sourceIndex, parent)
                if (
                    parent.inputArgs.has(oldName) ||
                    parent.outputArgs.has(oldName) ||
                    parentPersistents.has(oldName)
                ) {
                    ownerScope = parent
                    break
                }
                if (parent.variables.has(oldName)) {
                    ownerScope = parent
                }
            }
        }
        const ctxByScope = new Map<MatlabFunctionScopeInfo, ValidatorScopeContext>()
        for (const s of scopes) {
            if (s.scope instanceof MatlabFunctionScopeInfo) {
                ctxByScope.set(s.scope, s)
            }
        }
        const editedScopeKeys = new Set<string>()
        for (const edit of targetFileEdits) {
            editedScopeKeys.add(findEnclosingValidatorScope(scopes, edit.location.range.start).scopeKey)
        }
        for (const ctx of scopes) {
            if (ctx.scope === ownerScope) {
                affectedScopes.push(ctx)
                continue
            }
            const ownerIdx = ctx.parentFunctionScopes.indexOf(ownerScope)
            if (ownerIdx < 0 || !(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            // Check whether a strict descendant is completely shielded from sharing the
            // renamed outer variable `newName` (note: shadowing `oldName` does NOT shield
            // against sharing `newName`, and nested `persistent`/`global newName` is a
            // MATLAB compile error when an enclosing function defines `newName`):
            //  1. Unedited scope shielded by a strictly-below `inputArgs`/`outputArgs` parameter `newName`.
            //  2. Unedited scope with no own `newName` variable binding shielded by
            //     an unambiguous strictly-below exact import for `newName`.
            const subChain: MatlabFunctionScopeInfo[] = [
                ...ctx.parentFunctionScopes.slice(ownerIdx + 1),
                ctx.scope
            ]
            const hasEditInScope = editedScopeKeys.has(ctx.scopeKey)
            const shieldedByNewNameParam =
                !hasEditInScope &&
                subChain.some(s => s.inputArgs.has(newName) || s.outputArgs.has(newName))
            const shieldedByExactImport =
                !hasEditInScope &&
                !collectOwnScopeBoundVariables(ctx.scope, sourceIndex).has(newName) &&
                !hasDirectNestedFunction(ctx.scope, newName) &&
                !subChain.some(s => ctxByScope.get(s)?.importTable.hasOwnAmbiguity === true) &&
                subChain.some(s => ctxByScope.get(s)?.importTable.getOwnExactByAlias().has(newName) === true)
            if (shieldedByNewNameParam || shieldedByExactImport) {
                continue
            }
            affectedScopes.push(ctx)
        }
    } else {
        affectedScopes.push(enclosingCtx)
    }

    // Check every affected scope for variable, function, import, or bare-reference collisions.
    // Bindings (variables, functions, explicit imports) are emitted once per physical range in
    // first-encounter order; bare calls remain separate per occurrence.
    const topLevelConflict = codeInfo.globalScopeInfo.functionScopes.get(newName)
    const classdefDecl = codeInfo.globalScopeInfo.classScope?.classdefInfo?.declarationNameId
    const isScriptFile = classdefDecl == null && !Array.from(codeInfo.globalScopeInfo.functionScopes.values()).some(fn => fn.isPublic)
    if (target.localSubtype === 'local_function' && isScriptFile) {
        const scriptStem = FileNameUtils.getFileBasenameWithoutExt(targetUri)
        if (scriptStem != null && scriptStem.length > 0 && (
            scriptStem === newName ||
            ((process.platform === 'win32' || process.platform === 'darwin') && scriptStem.toLowerCase() === newName.toLowerCase())
        )) {
            const declRange = target.localDeclarations[0]?.range ?? Range.create(targetPosition, targetPosition)
            conflicts.binding(
                'primary_function',
                targetUri,
                declRange,
                `Renaming local function "${oldName}" to "${newName}" collides with script file name "${scriptStem}".`
            )
        }
    }
    const variableBindings = resolveScopeVariableBindings(scopes, sourceIndex, newName)
    const emitFunctionConflict = (
        fnInfo: MatlabFunctionInfo | undefined,
        bindingKind: LexicalBindingKind,
        ctx: ValidatorScopeContext
    ): void => {
        if (fnInfo?.functionScopeInfo != null) {
            conflicts.binding(bindingKind, targetUri, fnInfo.functionScopeInfo.declarationNameId.range, bindingConflictMessage(bindingKind, oldName, newName, targetUri, ctx))
        }
    }
    for (const ctx of affectedScopes) {
        const variableRange = variableBindings.get(ctx.scope)
        if (variableRange != null) {
            conflicts.binding('variable', targetUri, variableRange, bindingConflictMessage('variable', oldName, newName, targetUri, ctx))
        }

        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
            emitFunctionConflict(ctx.scope.functionScopes.get(newName), 'nested_function', ctx)
            for (const parent of ctx.parentFunctionScopes) {
                emitFunctionConflict(parent.functionScopes.get(newName), 'nested_function', ctx)
            }
        }
        if (topLevelConflict != null) {
            emitFunctionConflict(topLevelConflict, topLevelConflict.isPublic ? 'primary_function' : 'local_function', ctx)
        }
        if (classdefDecl != null && classdefDecl.name === newName) {
            conflicts.binding(
                'class_name',
                targetUri,
                classdefDecl.range,
                `Renaming "${oldName}" to "${newName}" collides with class "${newName}" in "${targetUri}".`
            )
        }

        const winningImport = ctx.importTable.getEffectiveExactItems().find(item => item.alias === newName)
        if (winningImport != null && winningImport.components.length > 0) {
            const importRange = winningImport.components[winningImport.components.length - 1].range
            conflicts.binding('explicit_import', winningImport.uri, importRange, bindingConflictMessage('explicit_import', oldName, newName, targetUri, ctx, winningImport.qualifiedName))
        }

        // Reject shadowing ANY existing bare function/unbound or class reference in the affected scope!
        const uneditedBareRanges = collectUneditedBareReferencesInScope(
            ctx, codeInfo, targetUri, sourceIndex, newName, edits, scopes
        )
        for (const refRange of uneditedBareRanges) {
            conflicts.site(
                'shadows_bare_reference',
                targetUri,
                refRange,
                `Renaming "${oldName}" to "${newName}" would shadow existing call/reference "${newName}" at line ${refRange.start.line + 1}.`
            )
        }
    }

    return conflicts.result()
}
