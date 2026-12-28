// Copyright 2026 The MathWorks, Inc.

import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, Socket } from 'node:net'
import { json } from 'node:stream/consumers'
import type { CodeInfo } from './FileInfoIndex'

/** Accept the first complete reply from one local Windows parse. The original MVM call still owns errors. */
export default async function withLocalDocumentReply<T> (
    request: (id: string) => Promise<T>
): Promise<T | { codeInfo: CodeInfo }> {
    const id = randomUUID()
    const pipe = createServer()
    let reader: Socket | undefined
    try {
        await once(pipe.listen('\\\\.\\pipe\\matlabls-index-' + id), 'listening')
        const incoming = once(pipe, 'connection').then(async ([socket]: Socket[]) => {
            reader = socket
            return { codeInfo: await json(socket) as CodeInfo }
        })
        const regular = request(id)
        return await Promise.race([regular, incoming.catch(() => regular)])
    } finally {
        pipe.close()
        reader?.destroy()
    }
}
