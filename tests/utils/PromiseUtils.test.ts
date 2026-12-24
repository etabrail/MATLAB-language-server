// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'

import { createResolvablePromise, ResolvablePromise } from '../../src/utils/PromiseUtils'

describe('PromiseUtils', () => {
    describe('#createResolvablePromise', () => {
        it('resolves a default void promise with no argument', async () => {
            const pending: ResolvablePromise<void> = createResolvablePromise()
            pending.resolve()
            const result = await pending
            assert.strictEqual(result, undefined)
        })

        it('rejects a void promise with or without an explicit reason', async () => {
            const withReason = createResolvablePromise()
            const err = new Error('aborted')
            withReason.reject(err)
            await assert.rejects(withReason, thrown => thrown === err)

            const withoutReason = createResolvablePromise()
            withoutReason.reject()
            await assert.rejects(withoutReason, thrown => thrown === undefined)
        })

        it('resolves a typed promise with a value or a PromiseLike', async () => {
            const direct = createResolvablePromise<string>()
            direct.resolve('resolved-path')
            assert.strictEqual(await direct, 'resolved-path')

            const chained = createResolvablePromise<string>()
            chained.resolve(Promise.resolve('chained-path'))
            assert.strictEqual(await chained, 'chained-path')
        })
    })
})
