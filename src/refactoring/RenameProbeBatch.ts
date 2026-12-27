// Copyright 2026 The MathWorks, Inc.

import * as path from 'path'
import type { SymbolCollisionProbeRequest, SymbolCollisionProbeResult } from './MatlabRenameEnvironmentService'
import { normalizeFileSystemPath, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import type { RenameValidationInput, RenameValidationOutcome } from './RenameValidation'

export function parseWhichEntry (raw: string): {
    readonly isBuiltin: boolean
    readonly isMethod: boolean
    readonly isStaticMethod: boolean
    readonly isSimulink: boolean
    readonly isNotFound: boolean
    readonly isClassFolderEntry: boolean
    readonly isPackageEntry: boolean
    readonly fsPath: string | null
    readonly methodClassName: string | null
} {
    const trimmed = raw.trim()
    // Match ONLY documented MATLAB not-found strings (never arbitrary directory names containing "not found")!
    if (
        trimmed.length === 0 ||
        /^'[^']+'\s+not\s+found\.?$/i.test(trimmed) ||
        /^not\s+found\.?$/i.test(trimmed)
    ) {
        return {
            isBuiltin: false,
            isMethod: false,
            isStaticMethod: false,
            isSimulink: false,
            isNotFound: true,
            isClassFolderEntry: false,
            isPackageEntry: false,
            fsPath: null,
            methodClassName: null
        }
    }
    const isBuiltin = /^built-in\s*\(/i.test(trimmed) || /\bis a built-in\b/i.test(trimmed)
    const commentIdx = trimmed.search(/\s%\s/)
    const annotationPart = commentIdx >= 0 ? trimmed.slice(commentIdx) : ''
    const methodMatch = /%\s*([A-Za-z][A-Za-z0-9_.]*)\s+(static\s+)?method\b/i.exec(annotationPart)
    const isMethod = methodMatch != null
    const isStaticMethod = methodMatch?.[2] != null

    // Strip trailing ` % ...` annotations (e.g. ` % Shadowed`, ` % Has no license`, ` % Class method`)
    const pathPart = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim()
    // Only recognize actual `.slx`/`.mdl` files OR documented Simulink model/library annotations (never class methods or folder names!)
    const isSimulink =
        /\.(?:slx|mdl)$/i.test(pathPart) ||
        (!isMethod && /%\s*[^\n]*\bSimulink\b[^\n]*\b(?:model|library|subsystem|loaded)\b/i.test(annotationPart))
    let fsPath: string | null = null
    if (!isBuiltin && (path.isAbsolute(pathPart) || /^[A-Za-z]:[\\/]/.test(pathPart))) {
        fsPath = normalizeFileSystemPath(pathPart)
    } else if (isBuiltin) {
        const parenMatch = /^built-in\s*\(([^)]+)\)/i.exec(trimmed)
        if (parenMatch != null && parenMatch[1].trim().length > 0) {
            const inner = parenMatch[1].trim()
            if (path.isAbsolute(inner) || /^[A-Za-z]:[\\/]/.test(inner)) {
                fsPath = normalizeFileSystemPath(inner)
            }
        }
    }

    const normalizedSlashes = (fsPath ?? pathPart).replace(/\\/g, '/')
    const isClassFolderEntry = /(?:^|\/)@[A-Za-z][A-Za-z0-9_]*\//.test(normalizedSlashes)
    const isPackageEntry = /(?:^|\/)\+[A-Za-z][A-Za-z0-9_]*\//.test(normalizedSlashes)

    return {
        isBuiltin,
        isMethod,
        isStaticMethod,
        isSimulink,
        isNotFound: false,
        isClassFolderEntry,
        isPackageEntry,
        fsPath,
        methodClassName: methodMatch != null ? methodMatch[1] : null
    }
}

export interface CollisionLocation {
    readonly relatedUri?: string
}

export function probeLocation (entry: ReturnType<typeof parseWhichEntry>): CollisionLocation {
    if (entry.isBuiltin || entry.fsPath == null || !path.isAbsolute(entry.fsPath)) {
        return {}
    }
    return { relatedUri: toCanonicalFileUri(entry.fsPath) }
}

export interface RenameProbeResults {
    readonly ok: true
    readonly results: readonly SymbolCollisionProbeResult[]
    readonly wildcardIndices: ReadonlyMap<string, number>
}

/** Resolve each candidate once per caller directory and retain the order of the MATLAB response. */
export class RenameProbeBatch {
    private readonly requests: SymbolCollisionProbeRequest[] = []
    private readonly indices = new Map<string, number>()
    private readonly wildcardIndices = new Map<string, number>()

    add (candidate: string, contextDir = ''): number {
        const normDir = contextDir.length > 0 ? normalizeFileSystemPath(contextDir) : ''
        const dirKey = process.platform === 'win32' ? normDir.toLowerCase() : normDir
        const k = `${dirKey}|${candidate}`
        const existing = this.indices.get(k)
        if (existing != null) {
            return existing
        }
        const idx = this.requests.length
        this.requests.push({ candidate, contextDir: normDir })
        this.indices.set(k, idx)
        return idx
    }

    addWildcard (candidate: string): void {
        this.wildcardIndices.set(candidate, this.add(candidate))
    }

    async run (
        provider: RenameValidationInput['renameEnvProvider'],
        scope: 'class' | 'workspace'
    ): Promise<RenameProbeResults | Extract<RenameValidationOutcome, { ok: false }>> {
        const results = this.requests.length === 0 ? [] : await provider.probeSymbolCollisions(this.requests)
        if (results == null || results.length !== this.requests.length) {
            const reason = scope === 'class'
                ? 'Unable to probe competing wildcard import candidates in MATLAB MVM.'
                : 'Failed to run serialized MATLAB which/builtin collision checks via MVM.'
            return { ok: false, status: 'partial', reason }
        }
        for (const pr of results) {
            if (pr.error != null) {
                const reason = scope === 'class'
                    ? `MATLAB collision probe failed for wildcard candidate "${pr.candidate}": ${pr.error}`
                    : `MATLAB collision probe failed for "${pr.candidate}": ${pr.error}`
                return { ok: false, status: 'partial', reason }
            }
        }
        return { ok: true, results, wildcardIndices: this.wildcardIndices }
    }
}
