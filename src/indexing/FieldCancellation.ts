// Copyright 2026 The MathWorks, Inc.

import { performance } from 'perf_hooks'
import { CancellationToken, LSPErrorCodes, ResponseError } from 'vscode-languageserver'

export class GraphNodeBudgetExceededError extends Error {
    constructor (
        public readonly nodeCount: number,
        public readonly maxNodes: number
    ) {
        super(`Workspace field analysis exceeded graph node budget (${nodeCount} >= ${maxNodes}); aborted to prevent memory exhaustion.`)
        this.name = 'GraphNodeBudgetExceededError'
    }
}

export function makeRequestCancelledError (): ResponseError<void> {
    return new ResponseError(LSPErrorCodes.RequestCancelled, 'MATLAB analysis cancelled.')
}

export function throwIfTokenCancelled (token?: CancellationToken): void {
    if (token?.isCancellationRequested === true) {
        throw makeRequestCancelledError()
    }
}

/**
 * Races an async operation against an LSP `CancellationToken` without cancelling
 * the underlying shared work, ensuring pre-cancelled tokens (`CancellationToken.Cancelled`,
 * whose `onCancellationRequested` is `Event.None`) reject immediately and listeners
 * are always disposed.
 */
export async function raceWithCancellation<T> (
    promise: Promise<T>,
    token?: CancellationToken
): Promise<T> {
    if (token == null) {
        return await promise
    }
    if (token.isCancellationRequested) {
        promise.catch(() => undefined)
        throw makeRequestCancelledError()
    }
    let disposable: { dispose: () => void } | undefined
    const cancelPromise = new Promise<never>((_resolve, reject) => {
        disposable = token.onCancellationRequested(() => {
            reject(makeRequestCancelledError())
        })
    })
    // Re-check after subscribing in case cancellation flipped synchronously.
    if (token.isCancellationRequested) {
        disposable?.dispose()
        cancelPromise.catch(() => undefined)
        promise.catch(() => undefined)
        throw makeRequestCancelledError()
    }
    try {
        const result = await Promise.race([promise, cancelPromise])
        throwIfTokenCancelled(token)
        return result
    } finally {
        disposable?.dispose()
    }
}

/**
 * Cooperative cancellation controller for CPU-bound field analysis loops.
 * Uses monotonic `performance.now()` and `setImmediate` (avoiding Windows' ~15.6ms
 * `setTimeout(0)` timer sleep penalty and `sinon.useFakeTimers` conflicts) so libuv
 * regularly enters the I/O poll phase to process incoming `$/cancelRequest` frames.
 */
export class CooperativeCancellation {
    private lastYieldAt: number
    private steps = 0

    constructor (
        private readonly token?: CancellationToken,
        private readonly yieldIntervalMs = 20,
        private readonly checkStride = 64
    ) {
        this.lastYieldAt = performance.now()
    }

    get isEnabled (): boolean {
        return this.token != null
    }

    get cancellationToken (): CancellationToken | undefined {
        return this.token
    }

    checkSync (): void {
        throwIfTokenCancelled(this.token)
    }

    /** Strided checkpoint for tight inner worklists and trampoline loops. */
    async checkpoint (): Promise<void> {
        if (this.token == null) {
            return
        }
        this.checkSync()
        this.steps += 1
        if (this.steps % this.checkStride !== 0) {
            return
        }
        await this.maybeYield()
    }

    /** Unstrided checkpoint for coarse outer loops (files, scopes, merges). */
    async checkpointNow (): Promise<void> {
        if (this.token == null) {
            return
        }
        this.checkSync()
        await this.maybeYield()
    }

    private async maybeYield (): Promise<void> {
        const now = performance.now()
        if (now - this.lastYieldAt < this.yieldIntervalMs) {
            return
        }
        await new Promise<void>(resolve => setImmediate(resolve))
        this.lastYieldAt = performance.now()
        this.checkSync()
    }
}
