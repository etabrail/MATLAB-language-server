// Copyright 2026 The MathWorks, Inc.

import MatlabLifecycleManager from '../../lifecycle/MatlabLifecycleManager'
import MVM from '../../mvm/impl/MVM'
import { MVMError } from '../../mvm/impl/MVMInterface'
import NotificationService, { Notification } from '../../notifications/NotificationService'
import Logger from '../../logging/Logger'

interface TestRunRequestData {
    runId: string
    testFiles: string[]
    testNames?: string[]
}

interface TestRunEvent {
    type: 'started' | 'finished' | 'complete' | 'output'
    testName: string
    text?: string
    error?: string
    status?: string
    duration?: number
    diagnostics?: unknown[]
}

const RUN_RESPONSE_CHANNEL = '/matlabls/testing/run/response'

export default class TestingService {
    private runCounter = 0

    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly mvm: MVM
    ) {
        NotificationService.registerNotificationListener(
            Notification.TestRunRequest,
            (data: TestRunRequestData) => {
                void this.handleTestRunRequest(data).catch(err => {
                    Logger.error(`Unhandled error in handleTestRunRequest: ${String(err)}`)
                    NotificationService.sendNotification(Notification.TestRunComplete, {
                        runId: data.runId,
                        error: 'Test execution failed unexpectedly'
                    })
                })
            }
        )
    }

    private async handleTestRunRequest (data: TestRunRequestData): Promise<void> {
        let matlabConnection: Awaited<ReturnType<MatlabLifecycleManager['getMatlabConnection']>> = null
        try {
            matlabConnection = await this.matlabLifecycleManager.getMatlabConnection()
        } catch (err) {
            Logger.error(`Failed to obtain MATLAB connection for test run: ${String(err)}`)
            NotificationService.sendNotification(Notification.TestRunComplete, {
                runId: data.runId,
                error: 'MATLAB is not connected'
            })
            return
        }

        if (matlabConnection == null || !this.mvm.isReady()) {
            NotificationService.sendNotification(Notification.TestRunComplete, {
                runId: data.runId,
                error: 'MATLAB is not connected'
            })
            return
        }

        const channelId = matlabConnection.getChannelId()
        const responseChannel = `${RUN_RESPONSE_CHANNEL}/${channelId}/${++this.runCounter}`
        let completed = false

        let disconnectListener: (() => void) | null = null
        let drainTimer: ReturnType<typeof setTimeout> | null = null
        const finishRun = (error?: string): void => {
            if (completed) {
                return
            }
            completed = true
            if (drainTimer != null) {
                clearTimeout(drainTimer)
                drainTimer = null
            }
            try {
                matlabConnection?.unsubscribe(responseSub)
            } catch {
                // Ignore unsubscribe errors when MATLAB connection is already torn down
            }
            if (disconnectListener != null) {
                this.matlabLifecycleManager.eventEmitter?.off('disconnected', disconnectListener)
                disconnectListener = null
            }
            try {
                NotificationService.sendNotification(Notification.TestRunComplete, {
                    runId: data.runId,
                    ...(error != null ? { error } : {})
                })
            } catch {
                // Ignore if LSP connection was torn down before deferred drain cleanup fired
            }
        }

        const responseSub = matlabConnection.subscribe(responseChannel, (message) => {
            const event = message as TestRunEvent

            if (event.type === 'complete') {
                finishRun(typeof event.error === 'string' && event.error.length > 0 ? event.error : undefined)
            } else if (event.type === 'output') {
                NotificationService.sendNotification(Notification.TestRunOutput, {
                    runId: data.runId,
                    text: event.text ?? ''
                })
            } else {
                NotificationService.sendNotification(Notification.TestRunEvent, {
                    runId: data.runId,
                    event
                })
            }
        })

        disconnectListener = () => {
            finishRun('MATLAB disconnected during test execution')
        }
        this.matlabLifecycleManager.eventEmitter?.once('disconnected', disconnectListener)

        if (!this.mvm.isReady()) {
            finishRun('MATLAB is not connected')
            return
        }

        // Wait (bounded) for Faye subscription handshake so fast test suites cannot publish `complete` before active
        const subPromise = responseSub as unknown as { then?: (onFulfilled: () => void, onRejected: () => void) => unknown }
        if (typeof subPromise?.then === 'function') {
            await new Promise<void>(resolve => {
                const subTimer = setTimeout(resolve, 2000)
                subTimer.unref?.()
                subPromise.then?.(
                    () => { clearTimeout(subTimer); resolve() },
                    () => { clearTimeout(subTimer); resolve() }
                )
            })
        }

        if (completed) {
            return
        }

        try {
            const mdaFiles = {
                mwtype: 'string',
                mwsize: [1, data.testFiles.length],
                mwdata: data.testFiles
            }

            const mdaNames = data.testNames != null && data.testNames.length > 0
                ? { mwtype: 'string', mwsize: [1, data.testNames.length], mwdata: data.testNames }
                : { mwtype: 'string', mwsize: [1, 0], mwdata: [] }

            const response = await this.mvm.feval(
                'matlabls.handlers.testing.runTests',
                0,
                [mdaFiles, mdaNames, responseChannel]
            )

            if ('error' in response) {
                const errorMsg = (response as MVMError).error.msg
                Logger.error('Error received while running tests:')
                Logger.error(errorMsg)
                finishRun(errorMsg)
            } else if (!completed) {
                // Guarantee completion & listener cleanup if a fast run's `complete` event was missed
                drainTimer = setTimeout(() => {
                    finishRun()
                }, 1000)
                drainTimer.unref?.()
            }
        } catch (err) {
            Logger.error('Error caught while running tests:')
            Logger.error(err as string)
            finishRun('Test execution failed unexpectedly')
        }
    }
}
