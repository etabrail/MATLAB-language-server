// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'

import {
    assertSupportedNodeRuntime, isSupportedNodeVersion, MINIMUM_NODE_MAJOR
} from '../src/NodeVersionGuard'

describe('NodeVersionGuard', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('accepts Node.js 26 and later and rejects older or malformed versions', () => {
        assert.strictEqual(MINIMUM_NODE_MAJOR, 26)
        assert.strictEqual(isSupportedNodeVersion('26.0.0'), true)
        assert.strictEqual(isSupportedNodeVersion('26.13.1'), true)
        assert.strictEqual(isSupportedNodeVersion('28.1.0'), true)
        assert.strictEqual(isSupportedNodeVersion('25.99.99'), false)
        assert.strictEqual(isSupportedNodeVersion('22.12.0'), false)
        assert.strictEqual(isSupportedNodeVersion('18.20.8'), false)
        assert.strictEqual(isSupportedNodeVersion('not-a-version'), false)
    })

    it('writes a clear stderr message and exits with code 1 on an unsupported runtime', () => {
        const writeStub = sinon.stub(process.stderr, 'write').returns(true)
        const exitStub = sinon.stub()

        assertSupportedNodeRuntime('22.12.0', exitStub as (code: number) => never)

        assert.strictEqual(exitStub.calledOnceWithExactly(1), true)
        assert.strictEqual(writeStub.calledOnce, true)
        const message = String(writeStub.firstCall.args[0])
        assert.ok(message.includes('>=26.0.0'))
        assert.ok(message.includes('v22.12.0'))
    })

    it('does not exit on a supported runtime', () => {
        const writeStub = sinon.stub(process.stderr, 'write').returns(true)
        const exitStub = sinon.stub()

        assertSupportedNodeRuntime('26.13.1', exitStub as (code: number) => never)

        assert.strictEqual(exitStub.called, false)
        assert.strictEqual(writeStub.called, false)
    })
})
