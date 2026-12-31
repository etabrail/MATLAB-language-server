// Copyright 2026 The MathWorks, Inc.

import { ChildProcess, spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { lookup } from 'node:dns'
import { readFile } from 'node:fs/promises'
import { LookupFunction } from 'node:net'
import { arch, platform } from 'node:os'
import { dirname } from 'node:path'
import Client = require('./faye.generated.cjs')

export enum LifecycleEventType {
    CONNECTED,
    DISCONNECTED
}

type LifecycleListener = (eventType: LifecycleEventType) => void
type Subscription = ReturnType<Client['subscribe']>

export abstract class MatlabConnection {
    protected client!: Client
    protected closed = false
    private listener?: LifecycleListener
    private nextChannelId = 0

    abstract initialize (port?: number, certPath?: string): Promise<void>

    close (): void {
        this.closed = true
        this.listener = undefined
        // Startup can be cancelled before MATLAB writes its connection details.
        this.client?.disconnect()
    }

    getChannelId (): string {
        return String(this.nextChannelId++)
    }

    publish (channel: string, message: Record<string, unknown>): void {
        this.client.publish('/matlab' + channel, message)
    }

    subscribe (channel: string, callback: (message: unknown) => void): Subscription {
        return this.client.subscribe('/matlab' + channel, callback)
    }

    unsubscribe (subscription: Subscription): void {
        subscription.cancel()
    }

    setLifecycleListener (callback: LifecycleListener): void {
        this.listener = callback
    }

    protected listen (): void {
        this.client.on('transport:up', () => this.listener?.(LifecycleEventType.CONNECTED))
        this.client.on('transport:down', () => this.listener?.(LifecycleEventType.DISCONNECTED))
    }
}

// MATLAB listens on IPv4. Keep localhost for certificate verification and SNI.
const lookupLocalMatlab: LookupFunction = (hostname, options, callback) => {
    if (hostname !== 'localhost') {
        lookup(hostname, options, callback)
    } else if (options.all === true) {
        callback(null, [{ address: '127.0.0.1', family: 4 }])
    } else {
        callback(null, '127.0.0.1', 4)
    }
}

class LocalMatlabConnection extends MatlabConnection {
    constructor (private readonly apiKey: string) {
        super()
    }

    async initialize (port: number, certPath: string): Promise<void> {
        const ca = await readFile(certPath)
        if (this.closed) throw new Error('MATLAB startup cancelled')
        this.client = new Client(`https://localhost:${port}/messageservice/async`, {
            tls: { ca, lookup: lookupLocalMatlab }
        })
        this.client.setHeader('mwapikey', this.apiKey)
        this.listen()
    }
}

class RemoteMatlabConnection extends MatlabConnection {
    constructor (private readonly url: string) {
        super()
    }

    async initialize (): Promise<void> {
        this.client = new Client(this.url)
        this.listen()
        this.publish('matlabls/connection/startup', {})
    }
}

interface MatlabProcessInfo {
    matlabProcess: ChildProcess
    matlabConnection: MatlabConnection
}

function createApiKey (): string {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~'
    return Array.from({ length: 1024 }, () => alphabet[randomInt(alphabet.length)]).join('')
}

class MatlabCommunicationManager {
    launchNewMatlab (command: string, args: string[], logDirectory: string, variables: NodeJS.ProcessEnv = {}): MatlabProcessInfo | null {
        const apiKey = createApiKey()
        const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('ELECTRON_') && !name.startsWith('VSCODE_'))
        const env = { ...Object.fromEntries(inherited), ...variables, MATLAB_LOG_DIR: logDirectory, MWAPIKEY: apiKey }

        // On Apple silicon, launch the bin/matlab executable from the MATLAB root.
        const cwd = platform() === 'darwin' && arch() === 'arm64' && command !== 'matlab'
            ? dirname(dirname(command))
            : undefined

        let matlabProcess: ChildProcess
        try {
            matlabProcess = spawn(command, args, { env, cwd })
        } catch {
            return null
        }
        return { matlabProcess, matlabConnection: new LocalMatlabConnection(apiKey) }
    }

    async connectToExistingMatlab (url: string): Promise<MatlabConnection> {
        return new RemoteMatlabConnection(url)
    }
}

export default new MatlabCommunicationManager()
