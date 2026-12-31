import { LookupFunction } from 'node:net'

// Faye subscriptions are thenable. MATLAB startup waits for the server acknowledgement.
interface Subscription extends PromiseLike<void> {
    cancel(): void
    unsubscribe(): void
}

declare class Client {
    constructor(url: string, options?: { tls: { ca: Buffer, lookup: LookupFunction } })
    on(event: 'transport:up' | 'transport:down', callback: () => void): void
    setHeader(name: string, value: string): void
    publish(channel: string, message: Record<string, unknown>): void
    subscribe(channel: string, callback: (message: unknown) => void): Subscription
    disconnect(): void
}

export = Client
