// Copyright 2022 - 2024 The MathWorks, Inc.

import { EventEmitter } from 'events'

import ConfigurationManager, { Argument, ConnectionTiming } from './ConfigurationManager'
import LifecycleNotificationHelper from './LifecycleNotificationHelper'
import { MatlabConnection } from './MatlabCommunicationManager'
import MatlabSession, { ConnectionState, LocalMatlabSession, launchNewMatlab, connectToMatlab } from './MatlabSession'

export default class MatlabLifecycleManager {
    eventEmitter = new EventEmitter()

    private matlabSession: MatlabSession | null = null
    private startingSession: MatlabSession | null = null
    private connectionPromise: Promise<MatlabSession> | null = null
    private establishedSessionGeneration = 0
    private disconnectGeneration = 0

    /**
     * Gets the current connection to MATLAB.
     *
     * @param startMatlab If no existing MATLAB connection exists, this determines whether
     * a new connection should be established. If true, this will attempt to establish a
     * new connection. If false, it will not and will return null.
     *
     * @returns The MATLAB connection object, or null if no connection exists.
     */
    async getMatlabConnection (startMatlab: boolean = false): Promise<MatlabConnection | null> {
        // If MATLAB is already connected, return the current connection
        if (this.matlabSession != null) {
            return this.matlabSession.getConnection()
        }

        // If MATLAB is actively connecting, wait for the connection to be established
        if (this.connectionPromise != null) {
            const connectionPromise = this.connectionPromise;
            return await new Promise<MatlabConnection | null>(resolve => {
                connectionPromise.then(matlabSession => {
                    resolve(matlabSession.getConnection())
                }).catch(() => {
                    resolve(null)
                })
            })
        }

        // No connection currently established or establishing. Attempt to connect to MATLAB if desired.
        const matlabConnectionTiming = (await ConfigurationManager.getConfiguration()).matlabConnectionTiming
        const shouldStartMatlab = startMatlab && matlabConnectionTiming !== ConnectionTiming.Never
        if (shouldStartMatlab) {
            try {
                const matlabSession = await this.connectToMatlab()
                return matlabSession.getConnection()
            } catch (err) {
                return null
            }
        } else {
            return null
        }
    }

    /**
     * Attempt to connect to MATLAB. This will not create a second connection to MATLAB
     * if a session already exists.
     *
     * @returns The active MATLAB session
     */
    async connectToMatlab (): Promise<MatlabSession> {
        // If MATLAB is already connected, do not try to connect again
        if (this.matlabSession != null) {
            return this.matlabSession
        }

        // If MATLAB is actively connecting, wait and return that session
        if (this.connectionPromise != null) {
            const connectionPromise = this.connectionPromise;
            // MATLAB is actively connecting
            return await new Promise<MatlabSession>((resolve, reject) => {
                connectionPromise.then(matlabSession => {
                    resolve(matlabSession)
                }).catch(reason => {
                    reject(reason)
                })
            })
        }

        // Start a new session
        if (shouldConnectToRemoteMatlab()) {
            return await this.connectToRemoteMatlab()
        } else {
            return await this.connectToLocalMatlab()
        }
    }

    /**
     * Terminate the current MATLAB session (including any in-progress startup session).
     *
     * Emits a 'disconnected' event when an established session is terminated.
     */
    disconnectFromMatlab (): void {
        const { establishedSession, startingSession } = this.detachActiveSessions()
        startingSession?.shutdown()
        establishedSession?.shutdown()
    }

    /**
     * Terminate the current MATLAB session (including any in-progress startup session) and wait
     * up to `timeoutMs` for child MATLAB processes to exit cleanly.
     */
    async disconnectFromMatlabAndWait (timeoutMs?: number): Promise<void> {
        const { establishedSession, startingSession } = this.detachActiveSessions()
        const sessions: MatlabSession[] = []
        if (startingSession != null) {
            sessions.push(startingSession)
        }
        if (establishedSession != null && establishedSession !== startingSession) {
            sessions.push(establishedSession)
        }
        await Promise.all(sessions.map(async session => await session.shutdownAndWait(timeoutMs)))
    }

    private detachActiveSessions (): { establishedSession: MatlabSession | null, startingSession: MatlabSession | null } {
        this.disconnectGeneration += 1
        const establishedSession = this.matlabSession
        const startingSession = this.startingSession
        const hadPendingConnection = this.connectionPromise != null
        this.startingSession = null
        this.connectionPromise = null
        if (hadPendingConnection) {
            this.eventEmitter.emit('launchCancelled')
            if (establishedSession == null && startingSession == null) {
                LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
            }
        }
        if (establishedSession != null) {
            this.matlabSession = null
            this.establishedSessionGeneration += 1
            this.eventEmitter.emit('disconnected')
        }
        return { establishedSession, startingSession }
    }

    /**
     * Determine if MATLAB is connected.
     *
     * @returns True if there is an active MATLAB session, false otherwise
     */
    isMatlabConnected (): boolean {
        return this.matlabSession != null || this.connectionPromise != null
    }

    /**
     * Synchronously checks whether a MATLAB session is fully established without
     * treating an in-progress `connectionPromise` startup as connected.
     */
    hasEstablishedMatlabSession (): boolean {
        return this.matlabSession != null
    }

    get localProcessId (): number | undefined {
        return this.matlabSession instanceof LocalMatlabSession ? this.matlabSession.processId : undefined
    }

    get isLocalSession (): boolean {
        return this.matlabSession instanceof LocalMatlabSession
    }

    /**
     * Synchronously returns a revision token identifying the currently established MATLAB
     * session (combining a monotonic lifecycle transition generation with the session ID),
     * or `null` when no MATLAB session is established.
     *
     * Detects disconnect/reconnect transitions occurring across an `await`, even if a session
     * is re-established before the check runs.
     */
    getEstablishedSessionRevision (): string | null {
        if (this.matlabSession == null) {
            return null
        }
        return `${this.establishedSessionGeneration}:${this.matlabSession.sessionId}`
    }

    /**
     * Gets the release of the currently connected MATLAB.
     *
     * @returns The MATLAB release (e.g. "R2023b") of the active session, or null if unknown
     */
    getMatlabRelease (): string | null {
        return this.matlabSession == null ? null : this.matlabSession.getMatlabRelease()
    }

    /** Full version of the active local session. Remote sessions do not supply launch data. */
    getMatlabVersion (): string | undefined {
        return this.matlabSession?.matlabVersion
    }

    /**
     * Starts a new session with a locally installed MATLAB instance.
     *
     * @returns The new MATLAB session
     */
    private async connectToLocalMatlab (): Promise<MatlabSession> {
        const launchGen = this.disconnectGeneration
        let createdSession: MatlabSession | null = null
        const rawPromise = launchNewMatlab(this, session => {
            createdSession = session
            if (this.disconnectGeneration !== launchGen) {
                // Shutdown occurred before session creation completed; tear down silently without clobbering newer status
                void session.shutdownAndWait(undefined, undefined, true)
                return
            }
            this.startingSession = session
        }, () => this.disconnectGeneration !== launchGen)

        const managedPromise = new Promise<MatlabSession>((resolve, reject) => {
            rawPromise.then(matlabSession => {
                if (this.startingSession === createdSession) {
                    this.startingSession = null
                }
                if (this.disconnectGeneration !== launchGen) {
                    void matlabSession.shutdownAndWait(undefined, undefined, true)
                    reject(new Error('MATLAB startup cancelled'))
                    return
                }
                this.matlabSession = matlabSession
                this.establishedSessionGeneration += 1
                this.matlabSession.eventEmitter.on('shutdown', () => {
                    if (this.matlabSession === matlabSession) {
                        this.matlabSession = null
                        this.establishedSessionGeneration += 1
                        this.eventEmitter.emit('disconnected')
                    }
                })
                this.eventEmitter.emit('connected')
                resolve(matlabSession)
            }).catch(reason => {
                reject(reason)
            }).finally(() => {
                if (this.startingSession === createdSession) {
                    this.startingSession = null
                }
                if (this.connectionPromise === managedPromise) {
                    this.connectionPromise = null
                }
            })
        })
        this.connectionPromise = managedPromise
        return await managedPromise
    }

    /**
     * Starts a new session with a MATLAB instance over a URL.
     *
     * @returns The new MATLAB session
     */
    private async connectToRemoteMatlab (): Promise<MatlabSession> {
        const launchGen = this.disconnectGeneration
        const url = ConfigurationManager.getArgument(Argument.MatlabUrl)
        let createdSession: MatlabSession | null = null
        const rawPromise = connectToMatlab(url, session => {
            createdSession = session
            if (this.disconnectGeneration !== launchGen) {
                void session.shutdownAndWait(undefined, undefined, true)
                return
            }
            this.startingSession = session
        }, () => this.disconnectGeneration !== launchGen)

        const managedPromise = new Promise<MatlabSession>((resolve, reject) => {
            rawPromise.then(matlabSession => {
                if (this.startingSession === createdSession) {
                    this.startingSession = null
                }
                if (this.disconnectGeneration !== launchGen) {
                    void matlabSession.shutdownAndWait(undefined, undefined, true)
                    reject(new Error('MATLAB startup cancelled'))
                    return
                }
                this.matlabSession = matlabSession
                this.establishedSessionGeneration += 1
                this.matlabSession.eventEmitter.on('shutdown', () => {
                    if (this.matlabSession === matlabSession) {
                        this.matlabSession = null
                        this.establishedSessionGeneration += 1
                        this.eventEmitter.emit('disconnected')
                    }
                })
                this.eventEmitter.emit('connected')
                resolve(matlabSession)
            }).catch(reason => {
                reject(reason)
            }).finally(() => {
                if (this.startingSession === createdSession) {
                    this.startingSession = null
                }
                if (this.connectionPromise === managedPromise) {
                    this.connectionPromise = null
                }
            })
        })
        this.connectionPromise = managedPromise
        return await managedPromise
    }
}

/**
 * Whether or not the language server should attempt to connect to an existing
 * MATLAB instance.
 *
 * @returns True if the language server should attempt to connect to an
 * already-running instance of MATLAB. False otherwise.
 */
function shouldConnectToRemoteMatlab (): boolean {
    // Assume we should connect to existing MATLAB if the matlabUrl startup flag has been provided
    return Boolean(ConfigurationManager.getArgument(Argument.MatlabUrl))
}
