// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import type { PathResolutionResult } from '../providers/navigation/PathResolver'

export interface PathResolverLike {
    resolvePath: (
        expression: string,
        contextUri: string,
        scopeKey?: string
    ) => Promise<PathResolutionResult>
}

export type ExpressionFileResolution = PathResolutionResult | {
    readonly status: 'directory'
    readonly fsPath: string
}

export async function isDirectoryPath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isDirectory()
    } catch {
        return false
    }
}

export async function isRegularFilePath (fsPath: string): Promise<boolean> {
    try {
        const stats = await fs.stat(fsPath)
        return stats.isFile()
    } catch {
        return false
    }
}

/** Resolves an expression and distinguishes directory targets from file targets. */
export async function resolveExpressionFileOnly (
    expression: string,
    contextUri: string,
    scopeKey: string,
    pathResolver: PathResolverLike,
    dirCheck: (fsPath: string) => Promise<boolean> = isDirectoryPath
): Promise<ExpressionFileResolution> {
    const result = await pathResolver.resolvePath(expression, contextUri, scopeKey)
    if (result.status !== 'resolved') {
        return result
    }
    if (await dirCheck(result.fsPath)) {
        return { status: 'directory', fsPath: result.fsPath }
    }
    return result
}
