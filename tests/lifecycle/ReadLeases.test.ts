// Copyright 2026 The MathWorks, Inc.

import assert from 'node:assert/strict'
import FileInfoIndex from '../../src/indexing/FileInfoIndex'
import ReadLeases from '../../src/lifecycle/ReadLeases'
import { MatlabAnalysisProtocolSession } from '../../src/lifecycle/MatlabAnalysisProtocol'
import PathResolver from '../../src/providers/navigation/PathResolver'
import getMockMvm from '../mocks/Mvm.mock'

describe('Revocable analysis reads', () => {
    const session = new MatlabAnalysisProtocolSession()
    const fileInfoIndex = new FileInfoIndex()
    const services = {
        workspaceIndexer: { canLease: () => true, getWorkspaceFolderUris: () => ['file:///C:/work'] },
        pathSynchronizer: { canLease: () => true, isSynchronizedWorkingFolder: () => true },
        fileInfoIndex,
        matlabLifecycleManager: { localProcessId: process.pid },
        ready: () => true
    }

    afterEach(() => { session.reset() })

    it('leaves the wire format unchanged unless both peers opt in', () => {
        const experimental = { matlabAnalysisProtocol: { version: 56 } }
        assert.deepEqual(session.negotiateFromInitialize({ experimental }), experimental)
        assert.equal(session.readLeases, false)
    })

    it('negotiates deltas only with compact runs and read leases', () => {
        const optIn = { matlabAnalysisProtocol: { version: 56 }, matlabReferenceDeltas: true }
        for (const matlabReadLeases of [true, false]) {
            for (const matlabReferenceRuns of [true, false]) {
                const experimental = { ...optIn, matlabReadLeases, matlabReferenceRuns }
                const accepted = session.negotiateFromInitialize({ experimental })
                assert.equal(accepted?.matlabReferenceDeltas === true, session.readLeases && matlabReferenceRuns)
            }
        }
    })

    it('denies a grant when a mutation overlaps response assembly', async () => {
        const result = await ReadLeases.run('file', services, async () => {
            ReadLeases.confirm('file')
            await Promise.resolve()
            fileInfoIndex.markDocumentOpen('file:///C:/work/main.m', 1)
            return { outcome: 'analyzed' }
        })
        assert.deepEqual(result, { outcome: 'analyzed' })
    })

    it('signals each previous event before path, document and session changes', async function () {
        session.negotiateFromInitialize({
            experimental: { matlabAnalysisProtocol: { version: 56 }, matlabReadLeases: true }
        })
        if (!session.readLeases) {
            if (process.platform === 'win32' && process.arch === 'x64' && process.getBuiltinModule('node:ffi') != null) {
                assert.fail('Expected Windows read leases')
            }
            return
        }
        const { functions } = process.getBuiltinModule('node:ffi').dlopen('kernel32.dll', {
            OpenEventW: { return: 'pointer', arguments: ['int32', 'int32', 'buffer'] },
            WaitForSingleObject: { return: 'int32', arguments: ['pointer', 'int32'] },
            CloseHandle: { return: 'int32', arguments: ['pointer'] }
        } as const)
        const resolver = new PathResolver(getMockMvm())
        for (const change of [
            () => resolver.invalidateCache('path'),
            () => fileInfoIndex.markDocumentOpen('file:///C:/work/main.m', 2),
            () => session.reset()
        ]) {
            const result = await ReadLeases.run<{ outcome: string, readLease?: { event: string } }>('file', services, () => {
                ReadLeases.confirm('file')
                return { outcome: 'analyzed' }
            })
            assert.ok(result.readLease)
            const handle = functions.OpenEventW(0x100000, 0, Buffer.from(result.readLease.event + '\0', 'utf16le'))
            try {
                assert.equal(functions.WaitForSingleObject(handle, 0), 258)
                change()
                assert.equal(functions.WaitForSingleObject(handle, 0), 0)
            } finally {
                functions.CloseHandle(handle)
            }
        }
    })
})
