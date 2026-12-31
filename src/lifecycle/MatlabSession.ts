// Copyright 2024-2026 The MathWorks, Inc.

import { ChildProcess, execFile, ExecFileException, spawnSync } from 'child_process'
import Logger from '../logging/Logger'
import { Actions, reportTelemetryAction } from '../logging/TelemetryUtils'
import NotificationService, { Notification } from '../notifications/NotificationService'
import ConfigurationManager, { Argument } from './ConfigurationManager'
import LifecycleNotificationHelper from './LifecycleNotificationHelper'
import MatlabCommunicationManager, { LifecycleEventType, MatlabConnection } from './MatlabCommunicationManager'

import * as chokidar from 'chokidar'
import * as fsPromises from 'fs/promises'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EventEmitter } from 'events'
import { checkIfMatlabDeprecated } from '../utils/DeprecationUtils'
import { getProxyEnvironmentVariables } from '../utils/ProxyUtils'
import MatlabLifecycleManager from './MatlabLifecycleManager'
import { normalizeFileSystemPath } from '../utils/CanonicalUriUtils'

import Licensing from '../licensing'
import { startLicensingServer } from '../licensing/server'
import { staticFolderPath } from '../licensing/config'
import ClientConnection from '../ClientConnection'
import { WorkspaceFolder } from 'vscode-languageserver'
import ClientCapabilitiesManager from './ClientCapabilitiesManager'

interface MatlabStartupInfo {
    pid: number
    port: number
    release: string
    version: string
    certFile: string
    sessionKey: string
}

export enum ConnectionState {
    CONNECTING = 'connecting',
    CONNECTED = 'connected',
    DISCONNECTED = 'disconnected'
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000
const GRACEFUL_SHUTDOWN_WAIT_MS = 2000
const SHUTDOWN_POLL_INTERVAL_MS = 50

/**
 * Launches and connects to a new MATLAB instance.
 *
 * @returns The MATLAB session
 */
export async function launchNewMatlab (
    matlabLifecycleManager: MatlabLifecycleManager,
    onSessionCreated?: (session: MatlabSession) => void,
    isCancelled?: () => boolean
): Promise<MatlabSession> {
    LifecycleNotificationHelper.didMatlabLaunchFail = false
    LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.CONNECTING)

    let environmentVariables: NodeJS.ProcessEnv = {}
    let sessionCreated = false
    const trackSessionCreated = (session: MatlabSession): void => {
        sessionCreated = true
        onSessionCreated?.(session)
    }

    try {
        // Trigger licensing workflows if required
        const configuration = await ConfigurationManager.getConfiguration()
        if (isCancelled?.() === true) {
            throw new Error('MATLAB startup cancelled')
        }
        if (configuration.signIn) {
            const licensing = new Licensing()
            await licensing.ready()
            if (isCancelled?.() === true) {
                throw new Error('MATLAB startup cancelled')
            }

            if (!licensing.isLicensed()) {
                const url = await startLicensingServer(staticFolderPath, matlabLifecycleManager)
                if (isCancelled?.() === true) {
                    throw new Error('MATLAB startup cancelled')
                }

                // If there's no cached licensing, start licensing server and send the url to the client
                NotificationService.sendNotification(Notification.LicensingServerUrl, url)
                NotificationService.sendNotification(Notification.LicensingData, licensing.getMinimalLicensingInfo())

                return await new Promise<MatlabSession>((resolve, reject) => {
                    let settled = false
                    const cleanup = (): void => {
                        matlabLifecycleManager.eventEmitter.removeListener('StartLicensedMatlab', onStartLicensed)
                        matlabLifecycleManager.eventEmitter.removeListener('launchCancelled', onCancelled)
                    }
                    const onCancelled = (): void => {
                        if (settled) return
                        settled = true
                        cleanup()
                        reject(new Error('MATLAB startup cancelled'))
                    }
                    const onStartLicensed = (): void => {
                        if (settled) return
                        matlabLifecycleManager.eventEmitter.removeListener('StartLicensedMatlab', onStartLicensed)
                        void (async () => {
                            try {
                                // Gather the environment variables specific to licensing and pass it on for MATLAB launch.
                                environmentVariables = await licensing.setupEnvironmentVariables()
                                if (settled || isCancelled?.() === true) {
                                    onCancelled()
                                    return
                                }
                                const session = await startMatlabSession(environmentVariables, trackSessionCreated)
                                if (settled || isCancelled?.() === true) {
                                    void session.shutdownAndWait(undefined, undefined, true)
                                    onCancelled()
                                    return
                                }
                                settled = true
                                cleanup()
                                resolve(session)
                            } catch (err: unknown) {
                                if (!settled) {
                                    settled = true
                                    cleanup()
                                    reject(err)
                                }
                            }
                        })()
                    }
                    if (isCancelled?.() === true) {
                        onCancelled()
                        return
                    }
                    // Setup a onetime event listener for starting matlab session with licensing environment variables.
                    // The 'StartLicensedMatlab' event will be fired by the licensing server after licensing is successful.
                    matlabLifecycleManager.eventEmitter.once('StartLicensedMatlab', onStartLicensed)
                    matlabLifecycleManager.eventEmitter.once('launchCancelled', onCancelled)
                })
            } else {
                // Found cached licensing, so just marshal environment variables and pass it on for MATLAB launch.
                NotificationService.sendNotification(Notification.LicensingData, licensing.getMinimalLicensingInfo())
                environmentVariables = await licensing.setupEnvironmentVariables()
                if (isCancelled?.() === true) {
                    throw new Error('MATLAB startup cancelled')
                }
                return await startMatlabSession(environmentVariables, trackSessionCreated)
            }
        } else {
            // Licensing workflows are not enabled, so start MATLAB as before.
            return await startMatlabSession(environmentVariables, trackSessionCreated)
        }
    } catch (err) {
        if (!sessionCreated && isCancelled?.() !== true) {
            LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
        }
        throw err
    }
}

/**
 * Starts a MATLAB session with the given environment variables.
 *
 * @param environmentVariables - The environment variables to be used when launching MATLAB.
 * @returns A promise that resolves to a MatlabSession object when MATLAB is successfully started and connected.
 * @throws Will reject the promise if there is an error in launching MATLAB or establishing the connection.
 */
async function startMatlabSession (
    environmentVariables: NodeJS.ProcessEnv,
    onSessionCreated?: (session: MatlabSession) => void
): Promise<MatlabSession> {
    return await new Promise<MatlabSession>((resolve, reject) => {
        let settled = false
        const resolveOnce = (session: MatlabSession): void => {
            if (settled) return
            settled = true
            resolve(session)
        }
        const rejectOnce = (err: unknown): void => {
            if (settled) return
            settled = true
            reject(err)
        }

        // Setup file watch for MATLAB starting (scoped per session so reconnects never read stale files)
        const matlabSession = new LocalMatlabSession()
        const outFile = path.join(Logger.logDir, `matlabls_conn_${matlabSession.sessionId}.json`)
        onSessionCreated?.(matlabSession as MatlabSession)

        if (!matlabSession.isActive()) {
            rejectOnce(new Error('MATLAB startup cancelled'))
            return
        }

        const watcher = chokidar.watch(outFile, {
            persistent: true,
            useFsEvents: false
        })

        matlabSession.eventEmitter.once('shutdown', () => {
            void watcher.close()
            void fsPromises.rm(outFile, { force: true })
            rejectOnce(new Error('MATLAB startup cancelled'))
        })

        // This callback will be triggered when MATLAB has launched and writes the watched file.
        watcher.on('add', () => {
            void (async () => {
                try {
                    if (!matlabSession.isActive()) {
                        void watcher.close()
                        return
                    }
                    Logger.log(`Started MATLAB (session ${matlabSession.sessionId})`)

                    // First change detected - close watcher
                    void watcher.close()

                    // Read startup info from file
                    const connectionInfo = await readStartupInfo(outFile)
                    const { pid, release, version, port, certFile, sessionKey } = connectionInfo

                    // If shutdown arrived while reading startup info, record the spawned MATLAB PID and abort immediately
                    if (!matlabSession.isActive()) {
                        matlabSession.recordMatlabPid(pid)
                        await matlabSession.shutdownAndWait()
                        void fsPromises.rm(outFile, { force: true })
                        return
                    }

                    // Check if the launched MATLAB is supported. We do not abort the connection, as this may
                    // be the user's desire and some functionality may work (although it is not guaranteed).
                    checkIfMatlabDeprecated(release)

                    // outFile is no longer needed - delete
                    void fsPromises.rm(outFile, { force: true })

                    await matlabSession.startConnection(port, certFile, pid, release, version)
                    if (!matlabSession.isActive()) {
                        await matlabSession.shutdownAndWait()
                        rejectOnce(new Error('MATLAB startup cancelled'))
                        return
                    }
                    LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.CONNECTED)
                    Logger.log(`MATLAB session ${matlabSession.sessionId} connected to ${release}`)
                    reportTelemetryAction(Actions.StartMatlab, release)
                    reportTelemetryAction(Actions.MatlabSessionKey, sessionKey)
                    resolveOnce(matlabSession as MatlabSession)
                } catch (reason: unknown) {
                    Logger.error(`MATLAB session ${matlabSession.sessionId} failed to connect`)
                    void watcher.close()
                    void fsPromises.rm(outFile, { force: true })
                    rejectOnce(reason)
                    matlabSession.shutdown()
                    reportTelemetryAction(Actions.StartMatlab, 'Failed to connect to MATLAB')
                }
            })()
        })

        void (async () => {
            try {
                // Get launch directory for MATLAB
                const clientConnection = ClientConnection.getConnection()
                let workspaceFolders: WorkspaceFolder[] | null = null
                if (ClientCapabilitiesManager.hasWorkspaceFolders()) {
                    workspaceFolders = await clientConnection.workspace.getWorkspaceFolders()
                }

                let launchDirectory: string | null = null
                if (workspaceFolders != null && workspaceFolders.length > 0) {
                    launchDirectory = normalizeFileSystemPath(workspaceFolders[0].uri)
                }

                // Launch MATLAB process
                Logger.log('Launching MATLAB...')
                const { command, args } = await getMatlabLaunchCommand(outFile, launchDirectory)
                if (!matlabSession.isActive()) {
                    void watcher.close()
                    rejectOnce(new Error('MATLAB startup cancelled'))
                    return
                }
                const envVars: NodeJS.ProcessEnv = {
                    ...environmentVariables, // Environment variables that we want to pass to MATLAB
                    ...getProxyEnvironmentVariables() // Proxy specific environment variables.
                }

                const matlabProcessInfo = MatlabCommunicationManager.launchNewMatlab(command, args, Logger.logDir, envVars)
                if (matlabProcessInfo == null) {
                    // Error occurred while spawning MATLAB process
                    rejectOnce(new Error('Failed to launch local MATLAB'))
                    matlabSession.shutdown('Error spawning MATLAB process')
                    void watcher.close()

                    Logger.error(`Error launching MATLAB with command: ${command}`)

                    LifecycleNotificationHelper.didMatlabLaunchFail = true
                    NotificationService.sendNotification(Notification.MatlabLaunchFailed)
                    return
                }

                // Initialize the new session
                const { matlabConnection, matlabProcess } = matlabProcessInfo
                matlabSession.initialize(matlabConnection, matlabProcess)
                if (!matlabSession.isActive()) {
                    void watcher.close()
                    await matlabSession.shutdownAndWait()
                    return
                }

                // Handles additional errors with launching the MATLAB process
                matlabProcess?.on('error', error => {
                    rejectOnce(new Error('Error from MATLAB child process'))

                    // Error occurred in child process
                    matlabSession.shutdown('Error launching MATLAB')
                    void watcher.close()

                    Logger.error(`Error launching MATLAB: (${error.name}) ${error.message}`)
                    if (error.stack != null) {
                        Logger.error(`Error stack:\n${error.stack}`)
                    }

                    LifecycleNotificationHelper.didMatlabLaunchFail = true
                    NotificationService.sendNotification(Notification.MatlabLaunchFailed)
                })

                // Handles the MATLAB process being terminated unexpectedly/externally.
                // This could include the user killing the process.
                matlabProcess.on('close', () => {
                    // Close connection
                    rejectOnce(new Error('MATLAB process terminated unexpectedly'))

                    Logger.log(`MATLAB process (session ${matlabSession.sessionId}) terminated`)
                    matlabSession.shutdown()
                })
            } catch (err: unknown) {
                void watcher.close()
                rejectOnce(err)
                matlabSession.shutdown('Error launching MATLAB')
            }
        })()
    })
}

/**
 * Connects to a MATLAB instance over the given URL.
 *
 * @param url The URL at which to find MATLAB
 *
 * @returns The MATLAB session
 */
export async function connectToMatlab (
    url: string,
    onSessionCreated?: (session: MatlabSession) => void,
    isCancelled?: () => boolean
): Promise<MatlabSession> {
    LifecycleNotificationHelper.notifyConnectionStatusChange(ConnectionState.CONNECTING)

    const matlabSession = new RemoteMatlabSession()
    onSessionCreated?.(matlabSession)

    try {
        if (isCancelled?.() === true) {
            matlabSession.shutdown(undefined, true)
            throw new Error('MATLAB startup cancelled')
        }
        const matlabConnection = await MatlabCommunicationManager.connectToExistingMatlab(url)
        if (isCancelled?.() === true) {
            matlabConnection.close()
            matlabSession.shutdown(undefined, true)
            throw new Error('MATLAB startup cancelled')
        }
        matlabSession.initialize(matlabConnection)

        await matlabSession.startConnection()
        if (isCancelled?.() === true) {
            matlabSession.shutdown(undefined, true)
            throw new Error('MATLAB startup cancelled')
        }
        return matlabSession
    } catch (err) {
        matlabSession.shutdown(undefined, isCancelled?.() === true)
        throw err
    }
}

/**
 * Represents an active session with MATLAB
 */
export default interface MatlabSession {
    /**
     * The ID of the current session. This is unique across all sessions
     * in the lifetime of the language server.
     */
    sessionId: number

    /**
     * Emits events for the session.
     *
     * Will emit a "shutdown" event when the session is terminated.
     */
    eventEmitter: EventEmitter

    /**
     * Instantiates the connection with MATLAB.
     *
     * @param args See {@link LocalMatlabSession#startConnection} and ${@link RemoteMatlabSession#startConnection}
     * for specific details.
     */
    startConnection: (...args: unknown[]) => Promise<void>

    /**
     * Gets the connection with MATLAB.
     *
     * @returns The connection with MATLAB, or null if no current connection exists
     */
    getConnection: () => MatlabConnection | null

    /**
     * Gets the release of the connected MATLAB.
     *
     * @returns the MATLAB release (e.g. "R2023b") or null if unknown
     */
    getMatlabRelease: () => string | null

    /** Full version from the local MATLAB launch, including the update number. */
    readonly matlabVersion?: string

    /**
     * Terminates the session
     */
    shutdown: (shutdownMessage?: string, suppressStatusNotification?: boolean) => void

    /**
     * Terminates the session and waits (bounded by `timeoutMs`) for child processes to exit.
     */
    shutdownAndWait: (timeoutMs?: number, shutdownMessage?: string, suppressStatusNotification?: boolean) => Promise<void>
}

let sessionIdCt = 1

abstract class AbstractMatlabSession implements MatlabSession {
    sessionId = sessionIdCt++
    eventEmitter = new EventEmitter()

    protected matlabConnection?: MatlabConnection
    protected matlabRelease?: string

    protected isValid = true

    isActive (): boolean {
        return this.isValid
    }

    getConnection (): MatlabConnection | null {
        return this.matlabConnection ?? null
    }

    getMatlabRelease (): string | null {
        return this.matlabRelease ?? null
    }

    abstract startConnection (...args: unknown[]): Promise<void>

    abstract shutdown (shutdownMessage?: string, suppressStatusNotification?: boolean): void

    async shutdownAndWait (_timeoutMs?: number, shutdownMessage?: string, suppressStatusNotification?: boolean): Promise<void> {
        this.shutdown(shutdownMessage, suppressStatusNotification)
    }

    protected notifyConnectionStatusChange (status: ConnectionState): void {
        if (this.isValid) {
            // Only sent notifications about status changes for valid
            // sessions, to avoid potential poor interactions between
            // a session shutting down and a new session starting.
            LifecycleNotificationHelper.notifyConnectionStatusChange(status)
        }
    }
}

function isProcessAlive (pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false
    }
    try {
        process.kill(pid, 0)
        return true
    } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        return code === 'EPERM'
    }
}

async function forceKillProcessTree (pid: number, timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    if (!isProcessAlive(pid)) {
        return
    }
    if (os.platform() === 'win32') {
        const boundedTimeout = Math.max(1000, Math.ceil(timeoutMs))
        await new Promise<void>(resolve => {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: boundedTimeout }, () => {
                resolve()
            })
        })
        return
    }
    try {
        process.kill(pid, 'SIGKILL')
    } catch {
        // Process already exited
    }
}

/**
 * Terminates the processes on Windows which already terminated processes had just started. taskkill misses a process
 * that is being created while it runs, such as the one which MATLAB starts within its first second.
 *
 * @param parentPids The IDs of the terminated processes
 * @param startedAfter Older processes are kept, because their parent may be a former process with the same ID
 */
function terminateLateChildrenSync (parentPids: number[], startedAfter: Date): void {
    const script = `
        $ids = @(${parentPids.join(', ')})
        $startedAfter = [datetime]'${startedAfter.toISOString()}'
        do {
            $children = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate | Where-Object {
                $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId -and $_.CreationDate -ge $startedAfter
            })
            foreach ($child in $children) {
                Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue
                $ids += $child.ProcessId
            }
        } while ($children.Count -gt 0)`
    // Best-effort, like taskkill: a failure must not prevent the remaining cleanup
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        timeout: DEFAULT_SHUTDOWN_TIMEOUT_MS,
        stdio: 'ignore'
    })
}

/**
 * Represents a session with a locally installed MATLAB.
 */
export class LocalMatlabSession extends AbstractMatlabSession {
    matlabVersion?: string
    private matlabProcess?: ChildProcess
    private matlabPid?: number
    private processExited = false
    private readonly createdAt = new Date()
    private readonly exitWaiters: Array<() => void> = []
    private shutdownPromise: Promise<void> | null = null

    initialize (matlabConnection: MatlabConnection, matlabProcess: ChildProcess): void {
        this.matlabConnection = matlabConnection
        this.matlabProcess = matlabProcess
        if (matlabProcess.exitCode !== null || matlabProcess.signalCode !== null) {
            this.processExited = true
        } else {
            const markExited = (): void => {
                if (this.processExited) {
                    return
                }
                this.processExited = true
                while (this.exitWaiters.length > 0) {
                    const resolve = this.exitWaiters.pop()
                    resolve?.()
                }
            }
            matlabProcess.once('exit', markExited)
            matlabProcess.once('close', markExited)

            // A server whose client disappears exits without an LSP exit notification, possibly while
            // an orderly shutdown is still running. MATLAB would outlive it, so terminate it here.
            const terminateWithServer = (): void => this.terminateTrackedProcessesSync()
            process.once('exit', terminateWithServer)
            matlabProcess.once('close', () => process.removeListener('exit', terminateWithServer))
        }

        this.setupListeners()
    }

    get processId (): number | undefined {
        return this.matlabPid
    }

    recordMatlabPid (matlabPid: number): void {
        this.matlabPid = matlabPid
    }

    /**
     * Instantiates the connection with MATLAB.
     *
     * @param port MATLAB's secure port number
     * @param certFile The file location for MATLAB's self-signed certificate
     * @param matlabPid MATLAB's process ID
     * @param matlabRelease The MATLAB release
     * @param matlabVersion The full version reported by MATLAB
     */
    async startConnection (port: number, certFile: string, matlabPid: number, matlabRelease: string, matlabVersion: string): Promise<void> {
        this.matlabPid = matlabPid
        this.matlabRelease = matlabRelease
        this.matlabVersion = matlabVersion

        if (this.matlabConnection == null) {
            Logger.error('Attempting to start connection to MATLAB without first initializing')
            return await Promise.reject(new Error('LocalMatlabSession not initialized'))
        }

        await this.matlabConnection.initialize(port, certFile)

        // initialize creates the client. Wait for the first subscription acknowledgement
        // before MVM sends its attach request, or the first request can time out.
        const ready = this.matlabConnection.subscribe('/matlabls/connection/ready', () => undefined)
        await ready
        this.matlabConnection.unsubscribe(ready)
    }

    shutdown (shutdownMessage?: string, suppressStatusNotification: boolean = false): void {
        this.markDisconnectedAndCloseConnection(shutdownMessage, suppressStatusNotification)
        this.terminateTrackedProcessesSync()
    }

    private markDisconnectedAndCloseConnection (shutdownMessage?: string, suppressStatusNotification: boolean = false): void {
        if (!this.isValid) {
            return
        }

        Logger.log(`Shutting down MATLAB session ${this.sessionId}`)

        // Report shutdown (best-effort; notification failures must never prevent terminating MATLAB)
        if (!suppressStatusNotification) {
            try {
                this.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
            } catch {
                // Client connection may already be closed or uninitialized
            }
        }
        try {
            reportTelemetryAction(Actions.ShutdownMatlab, shutdownMessage)
        } catch {
            // Telemetry failures must never prevent process cleanup
        }
        this.isValid = false
        this.eventEmitter.emit('shutdown')
        this.matlabConnection?.close()
    }

    private terminateTrackedProcessesSync (): void {
        if (os.platform() === 'win32') {
            // Kill full Windows process tree first so matlab.exe launcher does not orphan MATLAB.exe
            // before initmatlabls.m writes matlabPid (or orphan CEF/helper child processes post-connect).
            const terminatedPids = new Set<number>()
            for (const pid of this.getTrackedAlivePids()) {
                // Best-effort process tree termination; fall through to direct SIGTERM fallback
                const { stdout, stderr } = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
                    windowsHide: true,
                    timeout: 2000,
                    encoding: 'utf8'
                })
                // Each localized line names a process and its parent, which for the launcher is this server
                for (const [, id] of `${stdout ?? ''}${stderr ?? ''}`.matchAll(/PID\D*(\d+)/g)) {
                    terminatedPids.add(Number(id))
                }
            }
            terminatedPids.delete(process.pid)
            if (this.matlabPid == null && terminatedPids.size > 0) {
                terminateLateChildrenSync([...terminatedPids], this.createdAt)
            }
            if (this.matlabPid != null && isProcessAlive(this.matlabPid)) {
                try {
                    process.kill(this.matlabPid, 'SIGTERM')
                } catch {
                    Logger.warn('Unable to kill MATLAB child process - child process already killed')
                }
            }
        }
        try {
            if (!this.processExited) {
                this.matlabProcess?.kill('SIGTERM')
            }
        } catch {
            Logger.warn('Unable to kill MATLAB process - process already killed')
        }
    }

    async shutdownAndWait (
        timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS,
        shutdownMessage?: string,
        suppressStatusNotification: boolean = false
    ): Promise<void> {
        if (this.shutdownPromise != null) {
            return await this.shutdownPromise
        }
        const promise = this.performShutdownAndWait(timeoutMs, shutdownMessage, suppressStatusNotification)
        this.shutdownPromise = promise
        try {
            await promise
        } finally {
            if (this.shutdownPromise === promise) {
                this.shutdownPromise = null
            }
        }
    }

    private getTrackedAlivePids (): number[] {
        const pids = new Set<number>()
        if (this.matlabPid != null && isProcessAlive(this.matlabPid)) {
            pids.add(this.matlabPid)
        }
        const launcherPid = this.matlabProcess?.pid
        if (!this.processExited && launcherPid != null && isProcessAlive(launcherPid)) {
            pids.add(launcherPid)
        }
        return [...pids]
    }

    private isCompletelyExited (): boolean {
        const launcherRunning = this.matlabProcess != null && !this.processExited
        const childRunning = this.matlabPid != null && isProcessAlive(this.matlabPid)
        return !launcherRunning && !childRunning
    }

    private async waitForExitUntil (deadlineMs: number): Promise<boolean> {
        if (this.isCompletelyExited()) {
            return true
        }
        const remaining = deadlineMs - Date.now()
        if (remaining <= 0) {
            return false
        }

        return await new Promise<boolean>(resolve => {
            let settled = false
            const check = (): void => {
                if (this.isCompletelyExited()) {
                    finish(true)
                }
            }
            const finish = (exited: boolean): void => {
                if (settled) {
                    return
                }
                settled = true
                clearTimeout(timeoutTimer)
                clearInterval(pollTimer)
                const idx = this.exitWaiters.indexOf(check)
                if (idx >= 0) {
                    this.exitWaiters.splice(idx, 1)
                }
                resolve(exited)
            }

            this.exitWaiters.push(check)
            const pollTimer = setInterval(check, SHUTDOWN_POLL_INTERVAL_MS)
            const timeoutTimer = setTimeout(() => finish(this.isCompletelyExited()), remaining)
            pollTimer.unref?.()
            timeoutTimer.unref?.()
        })
    }

    private async performShutdownAndWait (
        timeoutMs: number,
        shutdownMessage?: string,
        suppressStatusNotification: boolean = false
    ): Promise<void> {
        const totalBudgetMs = Math.max(0, timeoutMs)
        const overallDeadline = Date.now() + totalBudgetMs

        this.markDisconnectedAndCloseConnection(shutdownMessage, suppressStatusNotification)

        if (os.platform() === 'win32') {
            // On Windows, TerminateProcess (process.kill SIGTERM) kills only a single PID and detaches child
            // processes before taskkill /T can traverse them. Run taskkill /T /F first while the tree is intact.
            // A MATLAB that is still starting is terminated synchronously below, so that the server cannot exit
            // before the processes which MATLAB had just started are terminated as well.
            const initialPids = this.matlabPid == null ? [] : this.getTrackedAlivePids()
            if (initialPids.length > 0) {
                const remainingBudget = Math.max(0, overallDeadline - Date.now())
                await Promise.all(initialPids.map(async pid => await forceKillProcessTree(pid, remainingBudget)))
            }
            if (!this.isCompletelyExited()) {
                this.terminateTrackedProcessesSync()
                await this.waitForExitUntil(overallDeadline)
            }
            return
        }

        // On POSIX, send graceful SIGTERM first, wait up to the grace window, then escalate to SIGKILL.
        this.terminateTrackedProcessesSync()
        if (this.isCompletelyExited()) {
            return
        }

        const graceBudgetMs = Math.min(totalBudgetMs, GRACEFUL_SHUTDOWN_WAIT_MS)
        if (graceBudgetMs > 0) {
            const exitedGracefully = await this.waitForExitUntil(Date.now() + graceBudgetMs)
            if (exitedGracefully) {
                return
            }
        }

        const alivePids = this.getTrackedAlivePids()
        const remainingBudget = Math.max(0, overallDeadline - Date.now())
        await Promise.all(alivePids.map(async pid => await forceKillProcessTree(pid, remainingBudget)))
        await this.waitForExitUntil(overallDeadline)
    }

    private setupListeners (): void {
        // Handle messages from MATLAB's standard err channel. Because MATLAB is launched
        // with the -log flag, all of MATLAB's output is pushed through stderr. Write this
        // to a log file
        this.matlabProcess?.stderr?.on('data', data => {
            const stderrStr: string = data.toString().trim()
            Logger.writeMatlabLog(stderrStr)
        })

        // Set up lifecycle listener
        this.matlabConnection?.setLifecycleListener(lifecycleEvent => {
            if (lifecycleEvent === LifecycleEventType.DISCONNECTED) {
                Logger.warn('Error while communicating with MATLAB - disconnecting')
                this.shutdown('Error while communicating with MATLAB')
            }
        })
    }
}

/**
 * Represents a session with a (potentially) remote MATLAB instance over a URL.
 */
class RemoteMatlabSession extends AbstractMatlabSession {
    initialize (matlabConnection: MatlabConnection): void {
        this.matlabConnection = matlabConnection

        this.setupListeners()
    }

    /**
     * Instantiates the connection with MATLAB.
     */
    async startConnection (): Promise<void> {
        if (this.matlabConnection == null) {
            Logger.error('Attempting to start connection to MATLAB without first initializing')
            return await Promise.reject(new Error('RemoteMatlabSession not initialized'))
        }

        return await this.matlabConnection?.initialize()
    }

    shutdown (shutdownMessage?: string, suppressStatusNotification: boolean = false): void {
        if (!this.isValid) {
            // Don't attempt to shut down more than once
            return
        }

        // Report shutdown (best-effort; notification failures must never prevent terminating MATLAB)
        if (!suppressStatusNotification) {
            try {
                this.notifyConnectionStatusChange(ConnectionState.DISCONNECTED)
            } catch {
                // Client connection may already be closed or uninitialized
            }
        }
        try {
            reportTelemetryAction(Actions.ShutdownMatlab, shutdownMessage)
        } catch {
            // Telemetry failures must never prevent process cleanup
        }
        this.isValid = false
        this.eventEmitter.emit('shutdown')

        // Close the connection
        this.matlabConnection?.close()
    }

    private setupListeners (): void {
        this.matlabConnection?.setLifecycleListener(lifecycleEvent => {
            if (lifecycleEvent === LifecycleEventType.CONNECTED) {
                this.notifyConnectionStatusChange(ConnectionState.CONNECTED)
            } else if (lifecycleEvent === LifecycleEventType.DISCONNECTED) {
                this.shutdown('Remote MATLAB disconnected')
            }
        })
    }
}

/**
 * Reads the startup info generated by MATLAB when it is launched.
 *
 * @param file The file from which to read
 * @returns The MATLAB startup info
 */
async function readStartupInfo (file: string): Promise<MatlabStartupInfo> {
    const data = await fsPromises.readFile(file)
    return JSON.parse(data.toString()) as MatlabStartupInfo
}

/**
 * Gets the command with which MATLAB should be launched.
 *
 * @param outFile The file in which MATLAB should output connection details
 * @returns The MATLAB launch command and arguments
 */
async function getMatlabLaunchCommand (outFile: string, launchDirectory: string | null): Promise<{ command: string, args: string[] }> {
    const configuration = await ConfigurationManager.getConfiguration()
    const matlabroot = configuration.installPath.trim()

    const command = (matlabroot === '') ? 'matlab' : await getMatlabExecutablePath(matlabroot)

    const args = [
        '-log',
        '-memmgr', 'release', // Memory manager
        '-noAppIcon', // Hide MATLAB application icon in taskbar/dock, if applicable
        '-nosplash', // Hide splash screen
        '-r', getMatlabStartupCommand(outFile, configuration.projectNotifications !== false), // Startup command
        '-nodesktop' // Hide the MATLAB desktop
    ]

    if (launchDirectory != null) {
        // Specify MATLAB startup directory
        args.push('-sd', launchDirectory)
    }

    // If licensing mode is NLM, add licmode arg (only when sign-in licensing is enabled)
    if (configuration.signIn) {
        const licensing = new Licensing()
        if (licensing.isNLMLicensing()) {
            args.push('-licmode')
            args.push('file')
        }
    }

    if (os.platform() === 'win32') {
        args.push('-noDisplayDesktop') // Workaround for '-nodesktop' on Windows until a better solution is implemented
        args.push('-wait')
    }

    const argsFromSettings = ConfigurationManager.getArgument(Argument.MatlabLaunchCommandArguments)?.trim() ?? ''
    if (argsFromSettings.length > 0) {
        args.push(...splitLaunchCommandArgs(argsFromSettings))
    }

    return {
        command,
        args
    }
}

export function splitLaunchCommandArgs (rawArgs: string): string[] {
    const tokens: string[] = []
    let current = ''
    let activeQuote: '"' | "'" | null = null
    let hasToken = false

    for (let i = 0; i < rawArgs.length; i++) {
        const ch = rawArgs[i]
        if (activeQuote != null) {
            if (ch === activeQuote) {
                activeQuote = null
            } else if (ch === '\\' && activeQuote === '"' && i + 1 < rawArgs.length && (rawArgs[i + 1] === '"' || rawArgs[i + 1] === '\\')) {
                current += rawArgs[i + 1]
                i++
            } else {
                current += ch
            }
        } else if (ch === '"' || ch === "'") {
            activeQuote = ch
            hasToken = true
        } else if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current)
                current = ''
                hasToken = false
            }
        } else {
            current += ch
            hasToken = true
        }
    }

    if (hasToken) {
        tokens.push(current)
    }

    return tokens
}

async function getMatlabExecutablePath (matlabroot: string): Promise<string> {
    // Default case - use /bin/matlab
    let executablePath = path.normalize(path.join(
        matlabroot,
        'bin',
        'matlab'
    ))

    if (os.platform() === 'win32') {
        // Append `.exe` on Windows
        executablePath += '.exe'
    } else if (os.platform() === 'darwin') {
        const locatorExecutable = path.normalize(path.join(
            matlabroot, 'bin', 'maca64', 'matlab_locator_exec'
        ));

        if (fs.existsSync(locatorExecutable)) {
            return await new Promise<string>(resolve => {
                execFile(
                    locatorExecutable,
                    [],
                    (error: ExecFileException | null, stdout: string, stderr: string) => {
                        if (error !== null) {
                            Logger.error(`Error from MATLAB locator executable: ${error.message}\n\tFalling back to 'bin/matlab'`)
                            resolve(executablePath)
                            return
                        }

                        // Response is of the format "app_path:<path_to_MATLAB.app>"
                        const appPath = stdout.substring(9).trim() // Strip away "app_path:"

                        if (appPath.length === 0) {
                            Logger.error('Missing app path. Falling back to \'bin/matlab\'')
                            resolve(executablePath)
                            return
                        }

                        // In some releases, the locator executable may return an invalid path.
                        // Verify that the path is absolute and that the MATLAB executable exists.
                        const appExecutablePath = path.normalize(path.join(
                            appPath, 'Contents', 'MacOS', 'MATLAB'
                        ))

                        if (!path.isAbsolute(appPath) || !fs.existsSync(appExecutablePath)) {
                            Logger.error(`Invalid app path: '${appPath}'. Falling back to 'bin/matlab'`)
                            resolve(executablePath)
                            return
                        }

                        resolve(appExecutablePath)
                    }
                )
            })
        } else {
            Logger.log('Unable to find MATLAB locator executable - falling back to \'bin/matlab\'')
        }
    }

    return executablePath
}

/**
 * Gets the MATLAB command which the MATLAB application should run at startup.
 *
 * Note: This will sanitize the file paths so that they can be safely used within
 * character vectors in MATLAB. This is done by replacing all single-quote characters
 * with double single-quotes.
 *
 * @param outFile The file in which MATLAB should output connection details
 * @param projectNotifications Whether MATLAB should report project open and close events
 * @returns The MATLAB startup command
 */
function getMatlabStartupCommand (outFile: string, projectNotifications: boolean): string {
    // Sanitize file paths for MATLAB:
    // Replace single-quotes in the file path with double single-quotes
    // to preserve the quote when used within a MATLAB character vector.
    const extensionInstallationDir = __dirname.replace(/'/g, "''")
    const outFilePath = outFile.replace(/'/g, "''")

    return `addpath(fullfile('${extensionInstallationDir}', '..', 'matlab')); initmatlabls('${outFilePath}', ${String(projectNotifications)})`
}
