// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import sinon from 'sinon'

import NotificationService, { Notification } from '../../src/notifications/NotificationService'
import { checkIfMatlabDeprecated } from '../../src/utils/DeprecationUtils'
import getMockConnection from '../mocks/Connection.mock'
import ClientConnection from '../../src/ClientConnection'

describe('DeprecationUtils', () => {
    let notificationStub: sinon.SinonStub

    beforeEach(() => {
        sinon.stub(ClientConnection, 'getConnection').returns(getMockConnection())
        notificationStub = sinon.stub(NotificationService, 'sendNotification')
    })

    afterEach(() => {
        sinon.restore()
    })

    it('tells the client that releases before R2026a are not supported', () => {
        checkIfMatlabDeprecated('R2025b')
        sinon.assert.calledOnceWithMatch(notificationStub, Notification.MatlabVersionDeprecation, {
            deprecationInfo: { matlabVersion: 'R2025b', minVersion: 'R2026a', futureMinVersion: 'R2026a' }
        })
    })

    it('says nothing about R2026a and later', () => {
        checkIfMatlabDeprecated('R2026a')
        checkIfMatlabDeprecated('R2027a')
        assert.strictEqual(notificationStub.called, false)
    })
})
