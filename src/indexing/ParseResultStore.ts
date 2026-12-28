// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as path from 'path'
import Logger from '../logging/Logger'
import { canonicalFileKey } from '../utils/CanonicalUriUtils'
import type { CodeInfo } from './FileInfoIndex'

/** The result of parsing one file, as returned by MATLAB. */
export interface FileParseResult {
    readonly filePath: string
    readonly codeData: CodeInfo
    readonly normalizedSource: string
    readonly rawByteSha256: string
}

function computeSha256 (data: string | Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex')
}

/**
 * Identifies the parser by the code which implements it, the MATLAB version which runs it and the size limit
 * which is passed to it.
 *
 * @param matlabCodeFolder The folder of the server's MATLAB code
 */
export async function computeParserId (matlabCodeFolder: string, matlabVersion: string, analysisLimit: number): Promise<string> {
    const parts = [matlabVersion, String(analysisLimit)]
    for (const folder of [['+matlabls', '+handlers', '+indexing'], ['+matlabls', '+internal']]) {
        const folderPath = path.join(matlabCodeFolder, ...folder)
        const entries = await fs.readdir(folderPath, { withFileTypes: true })
        for (const name of entries.filter(entry => entry.isFile()).map(entry => entry.name).sort()) {
            parts.push(name, computeSha256(await fs.readFile(path.join(folderPath, name))))
        }
    }
    return computeSha256(JSON.stringify(parts))
}

/**
 * Keeps the results of parsing files on disk, such that a later session has to parse only the files which changed.
 *
 * The parser's result depends only on the path and the content of a file. A stored result is therefore used only if
 * both are the same and if it was created by the same parser. The store is an optimisation: if it cannot be read or
 * written, it behaves as if it were empty.
 */
export default class ParseResultStore {
    static readonly FILE_NAME = 'parse_results.cache'

    private resultsByKey: Promise<Map<string, FileParseResult>> | undefined
    private parserId: string | undefined
    private hasNewResults = false

    /**
     * @param folder The folder which contains the file of the store
     * @param identifyParser Computes the identifier of the parser; called on the first access to a result
     */
    constructor (
        private readonly folder: string,
        private readonly identifyParser: () => Promise<string>
    ) {}

    /** Read the source only when there is a saved result to verify. */
    async find (filePath: string): Promise<FileParseResult | undefined> {
        const result = (await this.getResults()).get(canonicalFileKey(filePath))
        if (result?.filePath !== filePath) {
            return undefined
        }
        let content: Buffer
        try {
            content = await fs.readFile(filePath)
        } catch {
            return undefined
        }
        return result.rawByteSha256 === computeSha256(content) ? result : undefined
    }

    async add (result: FileParseResult): Promise<void> {
        (await this.getResults()).set(canonicalFileKey(result.filePath), result)
        this.hasNewResults = true
    }

    /**
     * Writes the store if there are new results.
     *
     * @param fileKeys The canonical keys of the files whose results to keep
     */
    async save (fileKeys: ReadonlySet<string>): Promise<void> {
        if (!this.hasNewResults || this.parserId == null) {
            return
        }
        const results = Array.from(await this.getResults()).filter(([key]) => fileKeys.has(key)).map(([, result]) => result)
        const content = JSON.stringify(results)
        const filePath = path.join(this.folder, ParseResultStore.FILE_NAME)
        const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`
        try {
            // replace the file in one step, as other sessions can read it at the same time
            await fs.mkdir(this.folder, { recursive: true })
            await fs.writeFile(temporaryPath, `${this.createHeader(content)}\n${content}`, 'utf8')
            await fs.rename(temporaryPath, filePath)
            this.hasNewResults = false
        } catch (err) {
            Logger.warn(`Could not store the parse results in ${filePath}: ${String(err)}`)
            await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
        }
    }

    private async getResults (): Promise<Map<string, FileParseResult>> {
        this.resultsByKey ??= this.load()
        return await this.resultsByKey
    }

    private async load (): Promise<Map<string, FileParseResult>> {
        const filePath = path.join(this.folder, ParseResultStore.FILE_NAME)
        try {
            this.parserId = await this.identifyParser()
            const text = await fs.readFile(filePath, 'utf8')
            const headerEnd = text.indexOf('\n')
            const content = text.slice(headerEnd + 1)
            if (text.slice(0, headerEnd) === this.createHeader(content)) {
                return new Map((JSON.parse(content) as FileParseResult[]).map(result => [canonicalFileKey(result.filePath), result]))
            }
            Logger.log(`The parse results in ${filePath} belong to another parser or are damaged, so all files are parsed again.`)
        } catch (err) {
            if (this.parserId == null || (err as NodeJS.ErrnoException).code !== 'ENOENT') {
                Logger.warn(`Could not read the parse results in ${filePath}: ${String(err)}`)
            }
        }
        return new Map()
    }

    /** Creates the first line of the file, which identifies the parser and the content. */
    private createHeader (content: string): string {
        return `${String(this.parserId)} ${computeSha256(content)}`
    }
}
