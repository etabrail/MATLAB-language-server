// Copyright 2026 The MathWorks, Inc.

import { AsyncLocalStorage } from 'node:async_hooks'
import { basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type FileInfoIndex from '../indexing/FileInfoIndex'
import type WorkspaceIndexer from '../indexing/WorkspaceIndexer'
import type { PathResolutionResult } from '../providers/navigation/PathResolver'
import type MatlabLifecycleManager from './MatlabLifecycleManager'
import type PathSynchronizer from './PathSynchronizer'

const eventFunctions = {
    CreateEventW: { return: 'pointer', arguments: ['pointer', 'int32', 'int32', 'buffer'] },
    SetEvent: { return: 'int32', arguments: ['pointer'] },
    CloseHandle: { return: 'int32', arguments: ['pointer'] }
} as const

type Events = import('node:ffi').WrappedFunctionsFromDefinitions<typeof eventFunctions>

function loadEvents (): Events | undefined {
    if (process.platform !== 'win32' || process.arch !== 'x64') return
    try {
        const ffi = process.getBuiltinModule('node:ffi')
        return ffi?.dlopen('kernel32.dll', eventFunctions).functions
    } catch {
        // FFI can be disabled by the runtime. Ordinary requests still work.
        return undefined
    }
}

interface Observation {
    synchronizedReferences: boolean
    revision?: number
    scope?: 'file' | 'references'
    scanned?: ReadonlySet<string>
    external: boolean
    resolved: Set<string>
}

interface Services {
    workspaceIndexer: Pick<WorkspaceIndexer, 'getWorkspaceFolderUris' | 'canLease'>
    fileInfoIndex: Pick<FileInfoIndex, 'getEntryByCanonicalKey' | 'getContentRevision' | 'getSingleChangedFileSince'>
    pathSynchronizer: Pick<PathSynchronizer, 'isSynchronizedWorkingFolder' | 'canLease'>
    matlabLifecycleManager: Pick<MatlabLifecycleManager, 'localProcessId'>
    ready: () => boolean
}

/**
 * One LSP connection owns the process. A manual-reset event represents one
 * interval of stable state. Never reset it. A late recipient must see either
 * the revoked event or an absent name, even if a new interval has begun.
 */
class ReadLeases {
    private readonly current = new AsyncLocalStorage<Observation>()
    private readonly names = new WeakMap<object, { uri: string, folder: string, name: string }>()
    private events?: ReturnType<typeof loadEvents>
    private active?: { event: string, handle: bigint }
    private revision = 0
    private previousInputs?: {
        index: Services['fileInfoIndex']
        root: string
        revision: number
        keys: string[]
        uris: string[]
        names: string[]
    }

    reset (): void {
        this.revoke()
        this.previousInputs = undefined
    }

    enable (): boolean {
        this.events ??= loadEvents()
        return this.events != null
    }

    revoke (): void {
        this.revision++
        if (this.active != null && this.events != null) {
            const { handle } = this.active
            if (this.events.SetEvent(handle) === 0) throw new Error('Could not revoke the active analysis lease.')
            this.events.CloseHandle(handle)
            this.active = undefined
        }
    }

    /** Called in the provider's final synchronous consistency section. */
    confirm (scope: 'file' | 'references', scanned?: ReadonlySet<string>): void {
        const read = this.current.getStore()
        if (read != null) {
            read.revision = this.revision
            read.scope = scope
            read.scanned = scanned
        }
    }

    async observe<T extends PathResolutionResult | PathResolutionResult[]> (operation: Promise<T>): Promise<T> {
        const read = this.current.getStore()
        const result = await operation
        if (read != null) {
            for (const entry of Array.isArray(result) ? result : [result]) {
                if (entry.status === 'resolved') read.resolved.add(entry.canonicalKey)
                else read.external = true
            }
        }
        return result
    }

    private inputs (read: Observation, root: string, index: Services['fileInfoIndex']): string[] | undefined {
        if (read.external || read.scanned == null || read.scanned.size === 0) return
        for (const key of read.resolved) {
            if (!read.scanned.has(key)) return
        }
        const revision = index.getContentRevision()
        const prior = this.previousInputs
        if (prior?.index === index && prior.root === root && prior.keys.length === read.scanned.size) {
            const changed = index.getSingleChangedFileSince(prior.revision)
            if (revision === prior.revision || changed != null) {
                let i = 0
                for (const key of read.scanned) {
                    if (key !== prior.keys[i]) break
                    if (key === changed) {
                        const item = index.getEntryByCanonicalKey(key)
                        if (item?.status !== 'ok' || item.lifecycleState !== 'closed' || item.uri !== prior.uris[i]) break
                    }
                    i++
                }
                if (i === prior.keys.length) {
                    prior.revision = revision
                    return prior.names
                }
            }
        }
        const uris: string[] = []
        const inputs: string[] = []
        const folder = root.toLowerCase()
        for (const key of read.scanned) {
            const item = index.getEntryByCanonicalKey(key)
            if (item == null || item.status !== 'ok' || item.lifecycleState !== 'closed') return
            let location = this.names.get(item)
            if (location?.uri !== item.uri) {
                const path = fileURLToPath(item.uri)
                location = { uri: item.uri, folder: dirname(path).toLowerCase(), name: basename(path) }
                this.names.set(item, location)
            }
            if (location.folder !== folder || !/^[a-zA-Z]\w*\.m$/.test(location.name)) return
            inputs.push(location.name)
            uris.push(item.uri)
        }
        this.previousInputs = { index, root, revision, keys: Array.from(read.scanned), uris, names: inputs }
        return inputs
    }

    get synchronizedReferences (): boolean {
        return this.current.getStore()?.synchronizedReferences === true
    }

    async run<R> (scope: 'file' | 'references', services: Services, query: () => Promise<R> | R, synchronizedReferences = false): Promise<R> {
        const read: Observation = { external: false, resolved: new Set(), synchronizedReferences }
        const result = await this.current.run(read, query)
        const { workspaceIndexer, fileInfoIndex, pathSynchronizer, matlabLifecycleManager, ready } = services
        const matlabPid = matlabLifecycleManager.localProcessId
        if (this.events == null || read.scope !== scope || read.revision !== this.revision ||
            !ready() || matlabPid == null || !workspaceIndexer.canLease(scope === 'references') ||
            !pathSynchronizer.canLease() || typeof result !== 'object' || result == null) return result
        const folders = workspaceIndexer.getWorkspaceFolderUris()
        if (folders.length !== 1) return result
        let inputs: string[] | undefined
        if (scope === 'references') {
            const root = fileURLToPath(folders[0])
            if (!pathSynchronizer.isSynchronizedWorkingFolder(root)) return result
            inputs = this.inputs(read, root, fileInfoIndex)
            if (inputs == null) return result
        }
        if (this.active == null) {
            const event = 'Local\\MatlabAnalysis-' + String(process.pid) + '-' + process.hrtime.bigint().toString()
            const handle = this.events.CreateEventW(BigInt(0), 1, 0, Buffer.from(event + '\0', 'utf16le'))
            if (handle === BigInt(0)) return result
            this.active = { event, handle }
        }
        return { ...result, readLease: { pid: process.pid, matlabPid, event: this.active.event, inputs } }
    }
}

export default new ReadLeases()
