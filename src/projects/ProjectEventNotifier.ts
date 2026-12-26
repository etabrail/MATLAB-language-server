// Copyright 2026 The MathWorks, Inc.

import Logger from '../logging/Logger'
import MatlabLifecycleManager from '../lifecycle/MatlabLifecycleManager'
import NotificationService, { Notification } from '../notifications/NotificationService'

interface OpenedEvent {
    Event: 'opened'
    Name: string
    RootFolder: string
    Description: string
}

interface ClosedEvent {
    Event: 'closed'
}

type ProjectEvent = OpenedEvent | ClosedEvent

interface EventSubscription {
    unsubscribe: () => void
}

/**
 * Handles project events from MATLAB and notifies the client when a project is opened or closed.
 */
export default class ProjectEventNotifier {
    private eventSubscription?: EventSubscription
    private connectGen = 0

    constructor (private readonly matlabLifecycleManager: MatlabLifecycleManager) {
        matlabLifecycleManager.eventEmitter.on('connected', () => {
            void this.setupListeners().catch(err => {
                Logger.warn(`Failed to set up MATLAB project event listeners: ${String(err)}`)
            })
        })
        matlabLifecycleManager.eventEmitter.on('disconnected', this.removeListeners.bind(this))
    }

    private async setupListeners (): Promise<void> {
        const gen = ++this.connectGen
        this.clearSubscription()
        const matlabConnection = await this.matlabLifecycleManager.getMatlabConnection()

        if (matlabConnection == null || gen !== this.connectGen) {
            return
        }

        const notificationChannel = '/matlabls/project/event'
        this.eventSubscription = matlabConnection.subscribe(notificationChannel, message => {
            const event = message as ProjectEvent

            if (event.Event === 'opened') {
                // Opened event
                NotificationService.sendNotification(Notification.ProjectOpened, {
                    name: event.Name,
                    rootFolder: event.RootFolder,
                    description: event.Description
                })
            } else {
                // Closed event
                NotificationService.sendNotification(Notification.ProjectClosed)
            }
        })
    }

    private clearSubscription (): void {
        const sub = this.eventSubscription
        this.eventSubscription = undefined
        if (sub != null) {
            try {
                sub.unsubscribe()
            } catch {
                // Ignore unsubscribe errors on closed connections so other 'disconnected' listeners still run
            }
        }
    }

    private removeListeners (): void {
        this.connectGen++
        this.clearSubscription()
    }
}
