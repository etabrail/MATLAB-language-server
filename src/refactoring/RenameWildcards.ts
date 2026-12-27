// Copyright 2026 The MathWorks, Inc.

import type { Location } from 'vscode-languageserver'
import { getWorkspaceMethodAttributes } from '../indexing/ClassHierarchyIndex'
import { classifyMethodAttributes, SourceIndex } from '../indexing/MatlabSourceRecovery'
import { isPositionWithinRange } from '../utils/PositionUtils'
import type { RenameValidationInput } from './RenameValidation'
import type { ValidatorScopeContext } from './RenameScopes'
import { RenameConflicts } from './RenameConflicts'
import { parseWhichEntry, CollisionLocation, probeLocation, RenameProbeResults } from './RenameProbeBatch'

/** Resolve imported names in MATLAB precedence order for one rename. */
export class RenameWildcards {
    constructor (private readonly input: RenameValidationInput, private readonly conflicts: RenameConflicts) {}

    workspaceSymbolUri (qualified: string): string | undefined {
        const { eligibleWorkspaceKeys, fileInfoIndex, documentManager, hierarchy } = this.input
        if (eligibleWorkspaceKeys == null) {
            return undefined
        }
        for (const wsKey of eligibleWorkspaceKeys) {
            const e = fileInfoIndex.getEntryByCanonicalKey(wsKey)
            if (e?.status !== 'ok' || e.codeInfo == null) {
                continue
            }
            const pkg = e.codeInfo.package
            const clsName = e.codeInfo.globalScopeInfo.classScope?.classdefInfo?.declarationNameId.name
            if (clsName != null) {
                const qCls = pkg.length > 0 ? `${pkg}.${clsName}` : clsName
                if (qCls === qualified) {
                    return e.uri
                }
                if (qualified.startsWith(`${qCls}.`)) {
                    const member = qualified.slice(qCls.length + 1)
                    const fnInfo = e.codeInfo.globalScopeInfo.classScope?.functionScopes.get(member)
                    if (fnInfo != null && !fnInfo.isConstructor && fnInfo.isStaticMethod) {
                        // MATLAB `import Class.*` only imports accessible (non-strictly-private) static methods.
                        const wsNode = hierarchy?.getWorkspaceClass(wsKey)
                        let isAccessibleStatic = false
                        if (wsNode != null) {
                            const attrs = getWorkspaceMethodAttributes(wsNode, fnInfo)
                            isAccessibleStatic = attrs.isStatic === true && attrs.isStrictlyPrivateAccess === false
                        } else {
                            const classdefInfo = e.codeInfo.globalScopeInfo.classScope?.classdefInfo
                            const declRange = fnInfo.prototypeDeclaration?.declarationNameId.range ??
                                fnInfo.functionScopeInfo?.declarationNameId.range
                            if (classdefInfo != null && declRange != null && isPositionWithinRange(declRange.start, classdefInfo.range)) {
                                const srcIdx = SourceIndex.forOpenDocumentUri(e.uri, fileInfoIndex, documentManager)
                                const parsed = classifyMethodAttributes(srcIdx, classdefInfo, declRange.start)
                                isAccessibleStatic = parsed != null && parsed.isStatic === true && parsed.isStrictlyPrivateAccess === false
                            } else {
                                isAccessibleStatic = fnInfo.isPublic
                            }
                        }
                        if (isAccessibleStatic) {
                            return e.uri
                        }
                    }
                }
            }
            for (const [fnName, fnInfo] of e.codeInfo.globalScopeInfo.functionScopes.entries()) {
                if (fnInfo.isPublic) {
                    const qFn = pkg.length > 0 ? `${pkg}.${fnName}` : fnName
                    if (qFn === qualified) {
                        return e.uri
                    }
                }
            }
        }
        return undefined
    }

    find (
        qualified: string,
        batch: RenameProbeResults,
        excludeSelf?: (fsPath: string | null) => boolean
    ): CollisionLocation | undefined {
        const uri = this.workspaceSymbolUri(qualified)
        if (uri != null) {
            return { relatedUri: uri }
        }
        const idx = batch.wildcardIndices.get(qualified)
        if (idx == null) {
            return undefined
        }
        const probe = batch.results[idx]
        if (probe.isBuiltin || probe.hasLoadedSimulinkModel) {
            return {}
        }
        for (const rawEntry of probe.entries) {
            const entry = parseWhichEntry(rawEntry)
            if (!entry.isNotFound && excludeSelf?.(entry.fsPath) !== true) {
                return probeLocation(entry)
            }
        }
        return undefined
    }

    evaluate (
        ctx: ValidatorScopeContext,
        loc: Location,
        callerUri: string,
        callerBaseName: string,
        targetQualifiedOrNull: string | null,
        findCandidate: (wcQualified: string) => CollisionLocation | undefined
    ): 'resolved' | 'captured' | 'none' {
        const { newName } = this.input
        const scopeImports = ctx.importTable.getScopeImports()
        for (const wPrefix of scopeImports.wildcardPrefixes) {
            const wcQualified = `${wPrefix}.${newName}`
            if (targetQualifiedOrNull != null && wcQualified === targetQualifiedOrNull) {
                return 'resolved'
            }
            const candidate = findCandidate(wcQualified)
            if (candidate != null) {
                this.conflicts.site(
                    'step5_wildcard_import_capture',
                    callerUri,
                    loc.range,
                    `At ${callerBaseName}:${loc.range.start.line + 1}, wildcard import "${wPrefix}.*" would capture "${newName}" (Step 5).`,
                    candidate.relatedUri
                )
                return 'captured'
            }
        }
        return 'none'
    }
}
