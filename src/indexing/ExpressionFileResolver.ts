// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import type PathResolver from '../providers/navigation/PathResolver'
import type { PathResolutionResult } from '../providers/navigation/PathResolver'

/** The path resolver, whose batched resolution is optional. */
export type PathResolverLike = Pick<PathResolver, 'resolvePath'> & Partial<Pick<PathResolver, 'resolvePathsBatch'>>

export interface ExpressionRequest {
    readonly expression: string
    readonly contextUri: string
    readonly scopeKey: string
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

/**
 * Resolves expressions with one MATLAB call and leaves the results in the cache of the path resolver,
 * from which it answers later requests for the same expressions.
 */
export async function prefetchExpressions (
    requests: readonly ExpressionRequest[],
    pathResolver: PathResolverLike
): Promise<void> {
    await pathResolver.resolvePathsBatch?.(requests.map(({ expression, contextUri, scopeKey }) =>
        ({ identifier: expression, contextFileUri: contextUri, scopeKey })
    ))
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
