// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import { CodeInfo } from '../../src/indexing/FileInfoIndex'
import PackagedCodeReader from '../../src/indexing/PackagedCode'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

interface PackagedFile {
    readonly code: string
    readonly codeInfo: CodeInfo
}

/** Places apps and live scripts on disk and answers for MATLAB when the server reads their code. */
export class PackagedCodeFixture {
    private readonly files = new Map<string, PackagedFile>()

    constructor (private readonly rootDir: string) {}

    readonly reader = new PackagedCodeReader(new MatlabLifecycleManager(), {
        isReady: () => true,
        feval: async (functionName: string, _nargout: number, args: any[]) => ({
            result: [functionName.endsWith('.readPackagedCode')
                ? args[0].mwdata.map((filePath: string) => this.read(filePath, args[1]))
                : this.files.get(canonicalFileKey(args[1]))?.codeInfo]
        })
    } as any)

    /** Adds a file. MATLAB cannot read it if `content` is omitted. */
    async add (relPath: string, content?: PackagedFile): Promise<string> {
        const filePath = path.join(this.rootDir, relPath)
        await fs.writeFile(filePath, 'package')
        if (content != null) this.files.set(canonicalFileKey(filePath), content)
        return toCanonicalFileUri(filePath)
    }

    private read (filePath: string, name: string): { filePath: string, code?: string, errorInfo?: string } {
        const code = this.files.get(canonicalFileKey(filePath))?.code
        if (code == null) return { filePath, errorInfo: 'Unable to read the file.' }
        return code.includes(name) ? { filePath, code } : { filePath }
    }
}
