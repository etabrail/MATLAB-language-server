// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import { FileChangeType, WorkspaceFolder } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { URI } from 'vscode-uri'

import ClientConnection from '../../src/ClientConnection'
import ClientCapabilitiesManager from '../../src/lifecycle/ClientCapabilitiesManager'
import ConfigurationManager, {
    ConnectionTiming,
    DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS,
    resolveWorkspaceIndexTimeoutMs,
    Settings
} from '../../src/lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import Indexer, { computeRawByteSha256 } from '../../src/indexing/Indexer'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import WorkspaceIndexer, { WorkspaceIndexTimeoutError } from '../../src/indexing/WorkspaceIndexer'
import { canonicalFileKey } from '../../src/utils/CanonicalUriUtils'
import getMockConnection from '../mocks/Connection.mock'
import getMockMvm from '../mocks/Mvm.mock'

function createRawCodeInfo (fnName: string): any {
    return {
        package: '',
        sections: makeMdaCell([]),
        classReferences: makeMdaCell([]),
        conditionalBlocks: makeMdaCell([]),
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: makeMdaCell([]),
            variableReferences: makeMdaCell([]),
            functionOrUnboundReferences: makeMdaCell([]),
            globals: makeMdaCell([]),
            functionScopes: makeMdaCell([{
                declarationNameId: { name: fnName, range: [0, 9, 0, 9 + fnName.length] },
                range: [0, 0, 1, 3],
                isPublic: true,
                isPrototype: false,
                isConstructor: false,
                isStaticMethod: false,
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                nestedScopes: makeMdaCell([]),
                inputArgs: makeMdaCell([]),
                outputArgs: makeMdaCell([]),
                argumentsBlocks: makeMdaCell([])
            }])
        }
    }
}

function makeMdaCell (items: any[]): { mwtype: 'cell', mwsize: [number, number], mwdata: any[] } {
    return {
        mwtype: 'cell',
        mwsize: [1, items.length],
        mwdata: items
    }
}

function createSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.Never,
        indexWorkspace: true,
        ignoredPaths: [],
        ignoredPathsBaseUri: undefined,
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

describe('WorkspaceIndexer & Indexer (Phase 1)', () => {
    let tempDirs: string[]
    let mockMvm: any
    let lifecycleManager: MatlabLifecycleManager
    let fileInfoIndex: FileInfoIndex
    let indexer: Indexer
    let workspaceIndexer: WorkspaceIndexer
    let documentIndexer: DocumentIndexer
    let workspaceFolders: WorkspaceFolder[]
    let folderChangedCb: ((event: { added: WorkspaceFolder[], removed: WorkspaceFolder[] }) => void) | undefined
    let configChangedCb: ((params: any) => void) | undefined
    let currentSettings: Settings

    async function createTempWorkspace (): Promise<string> {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-ws-idx-'))
        tempDirs.push(dir)
        return dir
    }

    async function writeTextFile (filePath: string, content: string | Buffer): Promise<string> {
        await fs.mkdir(path.dirname(filePath), { recursive: true })
        await fs.writeFile(filePath, content)
        return URI.file(filePath).toString()
    }

    beforeEach(() => {
        tempDirs = []
        mockMvm = getMockMvm()
        mockMvm.isReady.returns(true)
        lifecycleManager = new MatlabLifecycleManager()
        sinon.stub(lifecycleManager, 'getMatlabConnection').resolves({} as any)

        fileInfoIndex = new FileInfoIndex()
        indexer = new Indexer(lifecycleManager, mockMvm, fileInfoIndex)
        workspaceIndexer = new WorkspaceIndexer(indexer, fileInfoIndex)
        documentIndexer = new DocumentIndexer(indexer, fileInfoIndex)
        documentIndexer.addCloseReindexListener(ev => workspaceIndexer.trackCloseReindex(ev))
        documentIndexer.addOpenIndexedListener(ev => workspaceIndexer.handleOpenDocumentIndexed(ev))
        documentIndexer.setClassSiblingCoordinator((folder, options) => workspaceIndexer.indexClassFolderSiblings(folder, options))

        workspaceFolders = []
        folderChangedCb = undefined
        configChangedCb = undefined
        currentSettings = createSettings()

        const mockConnection: any = {
            ...getMockConnection(),
            onDidChangeConfiguration: (cb: any) => { configChangedCb = cb },
            workspace: {
                getWorkspaceFolders: sinon.stub().callsFake(async () => workspaceFolders),
                onDidChangeWorkspaceFolders: (cb: any) => { folderChangedCb = cb },
                getConfiguration: sinon.stub().callsFake(async () => ({ ...currentSettings }))
            },
            client: {
                register: sinon.stub().resolves()
            }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({
            workspace: {
                workspaceFolders: true,
                configuration: true
            }
        })
        sinon.stub(ConfigurationManager, 'getConfiguration').callsFake(async () => currentSettings)
        workspaceIndexer.setupCallbacks()
    })

    afterEach(async () => {
        sinon.restore()
        ClientConnection._clearConnection()
        await Promise.all(tempDirs.map(dir => fs.rm(dir, { recursive: true, force: true })))
    })

    it('resolves empty workspace as complete immediately in TS without calling MATLAB', async () => {
        const root = await createTempWorkspace()
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'empty' }]

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'complete')
        assert.strictEqual(state.eligibleFileKeys.size, 0)
        assert.strictEqual(mockMvm.feval.callCount, 0)
    })

    describe('with a cache folder', () => {
        let root: string
        let cacheFile: string
        let matlabVersion: string

        const sourceOf = (name: string, comment = ''): string => `function ${name}()\nend\n${comment}`

        /** Indexes the workspace as a new session and returns the names of the files which MATLAB parsed. */
        async function indexInNewSession (): Promise<string[]> {
            const parsedFiles: string[] = []
            mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
                if (fn === 'version') return { result: [matlabVersion] }
                assert.strictEqual(fn, 'matlabls.handlers.indexing.parseInfoFromFiles')
                const paths: string[] = args[0].mwdata
                parsedFiles.push(...paths.map(p => path.basename(p, '.m')))
                return {
                    result: [makeMdaCell(await Promise.all(paths.map(async (p, i) => {
                        if (args[2] != null) {
                            const code: string = args[2].mwdata[i]
                            const name = code.match(/^function (\w+)\(\)\n/)?.[1]
                            assert.ok(name != null)
                            return { filePath: p, status: 'ok', codeData: createRawCodeInfo(name) }
                        }
                        const source = await fs.readFile(p, 'utf8')
                        return {
                            filePath: p,
                            status: 'ok',
                            codeData: createRawCodeInfo(path.basename(p, '.m')),
                            normalizedSource: source,
                            rawByteSha256: computeRawByteSha256(source)
                        }
                    })))]
                }
            })
            fileInfoIndex = new FileInfoIndex()
            const matlabCodeFolder = path.resolve(__dirname, '..', '..', 'matlab')
            indexer = new Indexer(lifecycleManager, mockMvm, fileInfoIndex, matlabCodeFolder)
            workspaceIndexer = new WorkspaceIndexer(indexer, fileInfoIndex)
            workspaceIndexer.setupCallbacks()
            const state = await workspaceIndexer.ensureWorkspaceIndexed()
            assert.strictEqual(state.state, 'complete')
            return parsedFiles.sort()
        }

        beforeEach(async () => {
            root = await createTempWorkspace()
            matlabVersion = '26.2.0.1 (R2026b)'
            workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]
            currentSettings = createSettings({ indexCacheFolder: path.join(root, 'cache', 'matlab') })
            cacheFile = path.join(root, 'cache', 'matlab', 'parse_results.cache')
            for (const name of ['a', 'b', 'c']) {
                await writeTextFile(path.join(root, `${name}.m`), sourceOf(name))
            }
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
        })

        it('keeps the source and declaration together across fresh, cached and edited files', async () => {
            currentSettings.workspaceIndexSourceBatchSize = 3
            const changed = ['a', 'c', 'd']
            for (const name of changed) {
                const text = '\uFEFF' + sourceOf(name, '% edited').replace('\n', '\r\n').replace('end\n', 'end\r')
                await writeTextFile(path.join(root, name + '.m'), text)
            }
            assert.deepStrictEqual(await indexInNewSession(), changed)
            for (const name of ['a', 'b', 'c', 'd']) {
                const entry = fileInfoIndex.getEntry(URI.file(path.join(root, name + '.m')).toString())
                assert.strictEqual(entry?.normalizedSourceText, sourceOf(name, name === 'b' ? '' : '% edited'))
                assert.strictEqual(entry?.rawCodeInfo?.globalScope.functionScopes[0].declarationNameId.name, name)
            }
            assert.deepStrictEqual(await indexInNewSession(), [])
        })

        it('reuses the same cache with a local launch version and detects an update within the release', async () => {
            const version = sinon.stub(lifecycleManager, 'getMatlabVersion').returns(matlabVersion)
            assert.deepStrictEqual(await indexInNewSession(), [])
            version.returns('26.2.0.2 (R2026b)')
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
            assert.deepStrictEqual(await indexInNewSession(), [])
        })

        it('combines stored and fresh sources across batches in a new session', async () => {
            const names = Array.from({ length: 60 }, (_, i) => `item${String(i).padStart(2, '0')}`)
            for (const name of names) {
                await writeTextFile(path.join(root, `${name}.m`), sourceOf(name))
            }
            assert.deepStrictEqual(await indexInNewSession(), names)

            const changed = ['item01', 'item30', 'item59']
            for (const name of changed) {
                await writeTextFile(path.join(root, `${name}.m`), sourceOf(name, '% edited'))
            }
            assert.deepStrictEqual(await indexInNewSession(), changed)
            for (const name of names) {
                const uri = URI.file(path.join(root, `${name}.m`)).toString()
                const expected = sourceOf(name, changed.includes(name) ? '% edited' : '')
                assert.strictEqual(fileInfoIndex.getEntry(uri)?.normalizedSourceText, expected)
            }
            assert.deepStrictEqual(await indexInNewSession(), [])
        })

        it('parses only new and changed files in a later session', async () => {
            const getEntry = (name: string): any => fileInfoIndex.getEntry(URI.file(path.join(root, `${name}.m`)).toString())
            const { rawCodeInfo, normalizedSourceText, rawByteSha256 } = getEntry('a')
            assert.deepStrictEqual(await indexInNewSession(), [])
            const reused = getEntry('a')
            assert.deepStrictEqual(
                [reused.rawCodeInfo, reused.normalizedSourceText, reused.rawByteSha256], [rawCodeInfo, normalizedSourceText, rawByteSha256]
            )

            // change one file without changing its size or modification time
            const changedPath = path.join(root, 'b.m')
            const { atime, mtime } = await fs.stat(changedPath)
            await fs.writeFile(changedPath, sourceOf('b').replace('()', '( '))
            await fs.utimes(changedPath, atime, mtime)
            await writeTextFile(path.join(root, 'd.m'), sourceOf('d'))
            await fs.rm(path.join(root, 'c.m'))
            assert.deepStrictEqual(await indexInNewSession(), ['b', 'd'])
            assert.strictEqual(getEntry('b').normalizedSourceText, sourceOf('b').replace('()', '( '))
            assert.strictEqual(getEntry('c'), undefined)

            // the results of the deleted file are gone
            await writeTextFile(path.join(root, 'c.m'), sourceOf('c'))
            assert.deepStrictEqual(await indexInNewSession(), ['c'])
        })

        it('parses a file again if its path changes', async () => {
            await fs.mkdir(path.join(root, '+pkg'))
            await fs.rename(path.join(root, 'a.m'), path.join(root, '+pkg', 'a.m'))
            assert.deepStrictEqual(await indexInNewSession(), ['a'])
        })

        it('parses all files again with another MATLAB version or size limit', async () => {
            matlabVersion = '26.2.0.2 (R2026b) Update 1'
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
            currentSettings = { ...currentSettings, maxFileSizeForAnalysis: 1000 }
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
            assert.deepStrictEqual(await indexInNewSession(), [])
        })

        for (const { damage, change } of [
            { damage: 'truncated', change: (text: string) => text.slice(0, text.length / 2) },
            { damage: 'altered', change: (text: string) => text.replace('"isPublic":true', '"isPublic":false') },
            { damage: 'empty', change: () => '' }
        ]) {
            it(`parses all files again if the stored results are ${damage}`, async () => {
                const text = await fs.readFile(cacheFile, 'utf8')
                assert.notStrictEqual(change(text), text)
                await fs.writeFile(cacheFile, change(text))
                assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
                assert.deepStrictEqual(await indexInNewSession(), [])
            })
        }

        it('indexes the workspace if the results cannot be stored', async () => {
            currentSettings = createSettings({ indexCacheFolder: path.join(root, 'a.m') })
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
        })

        it('stores nothing without a cache folder', async () => {
            currentSettings = createSettings()
            await fs.rm(cacheFile)
            assert.deepStrictEqual(await indexInNewSession(), ['a', 'b', 'c'])
            assert.deepStrictEqual(await fs.readdir(path.dirname(cacheFile)), [])
        })
    })

    it('deduplicates overlapping workspace folders and applies always-ignored + ordered ignoredPaths with negations', async () => {
        const root = await createTempWorkspace()
        const srcDir = path.join(root, 'matlab', 'src')
        const keepFile = path.join(root, 'matlab', 'generated', 'keep.m')
        const dropFile = path.join(root, 'matlab', 'generated', 'drop.m')
        const srcFile = path.join(srcDir, 'alpha.m')
        const gitFile = path.join(root, '.git', 'hidden.m')
        const slprjFile = path.join(root, 'slprj', 'gen.m')

        await writeTextFile(srcFile, 'function alpha()\nend\n')
        await writeTextFile(keepFile, 'function keep()\nend\n')
        await writeTextFile(dropFile, 'function drop()\nend\n')
        await writeTextFile(gitFile, 'function hidden()\nend\n')
        await writeTextFile(slprjFile, 'function gen()\nend\n')

        currentSettings = createSettings({
            ignoredPaths: ['matlab/generated/**', '!matlab/generated/keep.m'],
            ignoredPathsBaseUri: URI.file(root).toString()
        })

        // Overlapping roots: repo root + nested matlab/src
        workspaceFolders = [
            { uri: URI.file(root).toString(), name: 'root' },
            { uri: URI.file(srcDir).toString(), name: 'src' }
        ]

        const requestedFiles: string[] = []
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            assert.strictEqual(fn, 'matlabls.handlers.indexing.parseInfoFromFiles')
            const filePaths: string[] = args[0].mwdata
            requestedFiles.push(...filePaths)
            return {
                result: [makeMdaCell(filePaths.map(fp => ({
                    filePath: fp,
                    status: 'ok',
                    codeData: createRawCodeInfo(path.basename(fp, '.m')),
                    normalizedSource: `function ${path.basename(fp, '.m')}()\nend\n`,
                    rawByteSha256: computeRawByteSha256(`function ${path.basename(fp, '.m')}()\nend\n`)
                })))]
            }
        })

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'complete')
        assert.strictEqual(requestedFiles.length, 2, 'Should deduplicate overlapping roots and exclude ignored files')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(srcFile).toString()), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(keepFile).toString()), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(dropFile).toString()), false)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(gitFile).toString()), false)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(slprjFile).toString()), false)

        // Same ignore matcher rejects watched-file admission for ignored files
        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: URI.file(dropFile).toString(), type: FileChangeType.Changed }]
        })
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(dropFile).toString()), false)
    })

    it('reports partial on per-file error and skippedSizeLimit without caching empty CodeInfo', async () => {
        const root = await createTempWorkspace()
        const okFile = path.join(root, 'good.m')
        const badFile = path.join(root, 'broken.m')
        const bigFile = path.join(root, 'huge.m')

        await writeTextFile(okFile, 'function good()\nend\n')
        await writeTextFile(badFile, 'function [broken\n')
        await writeTextFile(bigFile, '% huge\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => {
            const filePaths: string[] = args[0].mwdata
            return {
                result: [makeMdaCell(filePaths.map(fp => {
                    const name = path.basename(fp)
                    if (name === 'good.m') {
                        return { filePath: fp, status: 'ok', codeData: createRawCodeInfo('good'), normalizedSource: 'function good()\nend\n', rawByteSha256: computeRawByteSha256('function good()\nend\n') }
                    }
                    if (name === 'huge.m') {
                        return { filePath: fp, status: 'skippedSizeLimit', errorInfo: 'exceeded limit' }
                    }
                    return { filePath: fp, status: 'error', errorInfo: 'syntax error' }
                }))]
            }
        })

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'partial')
        assert.strictEqual(state.failedFiles.length, 1)
        assert.strictEqual(state.skippedFiles.length, 1)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(okFile).toString()), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(badFile).toString()), false)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(URI.file(bigFile).toString()), false)
        assert.strictEqual(fileInfoIndex.getEntry(URI.file(bigFile).toString())?.status, 'skippedSizeLimit')
        assert.strictEqual(fileInfoIndex.getEntry(URI.file(badFile).toString())?.status, 'error')
    })

    it('reports failed cleanly on fatal MVM batch error', async () => {
        const root = await createTempWorkspace()
        await writeTextFile(path.join(root, 'a.m'), 'function a()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.resolves({ error: { msg: 'MVM crashed' } })

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'failed')
        assert.match(state.error ?? '', /MVM crashed/)
    })

    it('shares one single-flight indexing run across concurrent callers', async () => {
        const root = await createTempWorkspace()
        await writeTextFile(path.join(root, 'only.m'), 'function only()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveBatch!: (value: any) => void
        mockMvm.feval.callsFake((_fn: string, _nargout: number, args: any[]) => {
            const fp = args[0].mwdata[0]
            return new Promise(resolve => {
                resolveBatch = () => resolve({
                    result: [makeMdaCell([{ filePath: fp, status: 'ok', codeData: createRawCodeInfo('only'), normalizedSource: 'function only()\nend\n', rawByteSha256: computeRawByteSha256('function only()\nend\n') }])]
                })
            })
        })

        const p1 = workspaceIndexer.indexWorkspace()
        const p2 = workspaceIndexer.ensureWorkspaceIndexed()
        const p3 = workspaceIndexer.ensureWorkspaceIndexed()

        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(mockMvm.feval.callCount, 1)
        resolveBatch(undefined)

        const [s1, s2, s3] = await Promise.all([p1, p2, p3])
        assert.strictEqual(s1.state, 'complete')
        assert.strictEqual(s2.state, 'complete')
        assert.strictEqual(s3.state, 'complete')
        assert.strictEqual(mockMvm.feval.callCount, 1)
    })

    it('joins didChangeWatchedFiles mutations and close-to-disk transitions into ensureWorkspaceIndexed', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'a.m')
        const fileB = path.join(root, 'b.m')
        const uriA = await writeTextFile(fileA, 'function a()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo(path.basename(fp, '.m')),
                        normalizedSource: `function ${path.basename(fp, '.m')}()\nend\n`,
                        rawByteSha256: computeRawByteSha256(`function ${path.basename(fp, '.m')}()\nend\n`)
                    })))]
                }
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                const name = path.basename(args[1], '.m')
                return { result: [createRawCodeInfo(name)] }
            }
            return { result: [] }
        })

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        // Create fileB on disk and notify watched-file creation
        const uriB = await writeTextFile(fileB, 'function b()\nend\n')
        void workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: uriB, type: FileChangeType.Created }]
        })

        const afterCreate = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterCreate.state, 'complete')
        assert.strictEqual(afterCreate.eligibleFileKeys.has(canonicalFileKey(uriB)), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uriB), true)

        // Open fileA with unsaved edit, then delete fileA on disk and close it -> close-to-disk evicts ENOENT
        const docA = TextDocument.create(uriA, 'matlab', 1, 'function a_edited()\nend\n')
        documentIndexer.handleDocumentOpened(docA)
        await documentIndexer.ensureDocumentIndexIsUpdated(docA)
        await fs.rm(fileA)
        void documentIndexer.handleDocumentClosed(uriA)

        const afterCloseDeleted = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterCloseDeleted.eligibleFileKeys.has(canonicalFileKey(uriA)), false)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uriA), false)
    })

    it('reuses the indexed parse across an unchanged visit and reads the disk again on close', async () => {
        const root = await createTempWorkspace()
        const file = path.join(root, 'visit.m')
        const source = 'function visit()\nend\n'
        const uri = await writeTextFile(file, '\uFEFF' + source.replace(/\n/g, '\r\n'))
        mockMvm.feval.onFirstCall().resolves({ result: [createRawCodeInfo('visit')] })
        mockMvm.feval.onSecondCall().resolves({ result: [createRawCodeInfo('changed')] })
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'ok')

        const doc = TextDocument.create(uri, 'matlab', 3, source)
        documentIndexer.handleDocumentOpened(doc)
        assert.ok(await documentIndexer.ensureDocumentIndexIsUpdated(doc))
        assert.strictEqual(fileInfoIndex.getEntry(uri)?.indexedOpenVersion, 3)
        assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('visit'))
        assert.strictEqual((await documentIndexer.handleDocumentClosed(uri)).status, 'ok')
        assert.strictEqual(fileInfoIndex.getEntry(uri)?.lifecycleState, 'closed')
        assert.strictEqual(mockMvm.feval.callCount, 1)

        documentIndexer.handleDocumentOpened(doc)
        await documentIndexer.ensureDocumentIndexIsUpdated(doc)
        await writeTextFile(file, 'function changed()\nend\n')
        assert.strictEqual((await documentIndexer.handleDocumentClosed(uri)).status, 'ok')
        assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('changed'))
        assert.strictEqual(mockMvm.feval.callCount, 2)
    })

    it('reindexes a watched function after formatting and reparses a changed declaration', async () => {
        const root = await createTempWorkspace()
        const file = path.join(root, 'visit.m')
        const source = 'function visit()\nend\n'
        const uri = await writeTextFile(file, source)
        const parsed = createRawCodeInfo('visit')
        parsed.sections = makeMdaCell([{ name: 'Section1', range: [0, 0, 2, 0], isExplicit: false }])
        mockMvm.feval.onFirstCall().resolves({ result: [parsed] })
        mockMvm.feval.onSecondCall().resolves({ result: [createRawCodeInfo('saved')] })
        await indexer.indexFileFromDisk(uri)

        const formatted = 'function visit()\n    % Run the example.\n  end\n'
        await writeTextFile(file, formatted)
        const token = fileInfoIndex.invalidateForDiskMutation(uri)
        assert.ok(token)
        assert.strictEqual((await indexer.indexFileFromDisk(uri, token)).status, 'ok')
        const current = fileInfoIndex.getEntry(uri)
        assert.strictEqual(current?.normalizedSourceText, formatted)
        assert.deepStrictEqual(current.rawCodeInfo?.globalScope.functionScopes[0].range, [0, 0, 2, 5])
        assert.strictEqual(mockMvm.feval.callCount, 1)

        await writeTextFile(file, 'function saved()\nend\n')
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'ok')
        assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('saved'))
        assert.strictEqual(mockMvm.feval.callCount, 2)
    })

    it('restores the indexed disk function after successive unsaved edits', async () => {
        const root = await createTempWorkspace()
        const file = path.join(root, 'visit.m')
        const source = 'function visit()\nend\n'
        const uri = await writeTextFile(file, source)
        mockMvm.feval.onFirstCall().resolves({ result: [createRawCodeInfo('visit')] })
        mockMvm.feval.onSecondCall().resolves({ result: [createRawCodeInfo('draft')] })
        mockMvm.feval.onThirdCall().resolves({ result: [createRawCodeInfo('revised')] })
        await indexer.indexFileFromDisk(uri)

        const draft = TextDocument.create(uri, 'matlab', 1, source.replace('visit', 'draft'))
        documentIndexer.handleDocumentOpened(draft)
        await documentIndexer.ensureDocumentIndexIsUpdated(draft)
        const revised = TextDocument.create(uri, 'matlab', 2, source.replace('visit', 'revised'))
        documentIndexer.handleDocumentChanged(revised)
        await documentIndexer.ensureDocumentIndexIsUpdated(revised)
        assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('revised'))

        await writeTextFile(file, source.replace(/\n/g, '\r\n'))
        assert.strictEqual((await documentIndexer.handleDocumentClosed(uri)).status, 'ok')
        assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has('visit'))
        assert.strictEqual(fileInfoIndex.getEntry(uri)?.normalizedSourceText, source)
        assert.strictEqual(mockMvm.feval.callCount, 3)
    })

    for (const change of ['none', 'source', 'session', 'analysis limit', 'forced refresh']) {
        it('checks the document record against disk during an @Class sibling scan after close with ' + change, async () => {
            const root = await createTempWorkspace()
            const file = path.join(root, '@Sensor', 'read.m')
            const source = 'function y = read(obj)\ny = obj.Value;\nend\n'
            const uri = await writeTextFile(file, source.replace(/\n/g, '\r\n'))
            const session = sinon.stub(lifecycleManager, 'getEstablishedSessionRevision').returns('first')
            sinon.stub(lifecycleManager, 'isLocalSession').get(() => true)
            sinon.stub(lifecycleManager, 'getMatlabRelease').returns('R2026b')
            const doc = TextDocument.create(uri, 'matlab', 1, source)
            await indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentOpen(uri, 1))
            const original = fileInfoIndex.getEntry(uri)?.rawCodeInfo
            assert.ok(original)
            fileInfoIndex.markDocumentClosed(uri)
            if (change === 'source') await writeTextFile(file, source.replace('Value', 'Other'))
            if (change === 'session') session.returns('second')
            if (change === 'analysis limit') currentSettings.maxFileSizeForAnalysis = 100
            mockMvm.feval.resolves({ result: [makeMdaCell([{ filePath: file, status: 'skippedSizeLimit' }])] })
            const result = await indexer.indexFiles([{ uri, fsPath: file, canonicalKey: canonicalFileKey(file) }], {
                reuseUnchangedClosedFiles: change !== 'forced refresh'
            })
            if (change === 'none') {
                sinon.assert.notCalled(mockMvm.feval)
                assert.deepStrictEqual(result.indexedFiles, [uri])
                assert.strictEqual(fileInfoIndex.getEntry(uri)?.rawCodeInfo, original)
                assert.strictEqual(fileInfoIndex.getEntry(uri)?.normalizedSourceText, source)
            } else {
                sinon.assert.calledOnce(mockMvm.feval)
                assert.deepStrictEqual(result.skippedFiles, [uri])
            }
        })
    }

    for (const change of ['disk file', 'session', 'analysis limit']) {
        it(`parses the disk file again on discard after a change to the ${change}`, async () => {
            const root = await createTempWorkspace()
            const file = path.join(root, 'visit.m')
            const uri = await writeTextFile(file, 'function visit()\nend\n')
            const session = sinon.stub(lifecycleManager, 'getEstablishedSessionRevision').returns('first')
            const name = change === 'disk file' ? 'saved' : 'visit'
            mockMvm.feval.onFirstCall().resolves({ result: [createRawCodeInfo('visit')] })
            mockMvm.feval.onSecondCall().resolves({ result: [createRawCodeInfo('draft')] })
            mockMvm.feval.onThirdCall().resolves({ result: [createRawCodeInfo(name)] })
            await indexer.indexFileFromDisk(uri)
            const draft = TextDocument.create(uri, 'matlab', 1, 'function draft()\nend\n')
            documentIndexer.handleDocumentOpened(draft)
            await documentIndexer.ensureDocumentIndexIsUpdated(draft)

            if (change === 'disk file') await writeTextFile(file, 'function saved()\nend\n')
            if (change === 'session') session.returns('second')
            if (change === 'analysis limit') currentSettings = createSettings({ maxFileSizeForAnalysis: 100 })
            assert.strictEqual((await documentIndexer.handleDocumentClosed(uri)).status, 'ok')
            assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has(name))
            assert.strictEqual(mockMvm.feval.callCount, 3)
        })
    }

    for (const change of ['none', 'failure', 'text', 'session', 'analysis limit', 'unknown session']) {
        it('shares only matching in-flight parses and respects write generations with ' + change, async () => {
            const root = await createTempWorkspace()
            const source = 'function visit()\nend\n'
            const uri = await writeTextFile(path.join(root, 'visit.m'), source.replace(/\n/g, '\r\n'))
            const session = sinon.stub(lifecycleManager, 'getEstablishedSessionRevision')
                .returns(change === 'unknown session' ? null : 'first')
            let enter!: () => void
            let release!: () => void
            const started = new Promise<void>(resolve => { enter = resolve })
            const done = new Promise<void>(resolve => { release = resolve })
            mockMvm.feval.onFirstCall().callsFake(async () => {
                enter()
                await done
                if (change === 'failure') return { error: { msg: 'parse failed' } }
                return { result: [createRawCodeInfo('visit')] }
            })
            mockMvm.feval.onSecondCall().resolves({ result: [createRawCodeInfo('fresh')] })
            const disk = indexer.indexFileFromDisk(uri)
            await started
            if (change === 'session') session.returns('second')
            if (change === 'analysis limit') currentSettings = createSettings({ maxFileSizeForAnalysis: 100 })
            const doc = TextDocument.create(uri, 'matlab', 1, change === 'text' ? source.replace('visit', 'fresh') : source)
            const open = indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentOpen(uri, 1))
            await new Promise<void>(resolve => setImmediate(resolve))
            release()
            assert.strictEqual((await disk).status, 'stale')
            assert.strictEqual((await open).status, change === 'failure' ? 'error' : 'ok')
            if (change === 'failure') {
                assert.strictEqual(mockMvm.feval.callCount, 1)
                assert.strictEqual((await indexer.indexDocumentWithResult(doc, fileInfoIndex.markDocumentChanged(uri, 1))).status, 'ok')
            }
            assert.strictEqual(mockMvm.feval.callCount, change === 'none' ? 1 : 2)
            assert.ok(fileInfoIndex.getCodeInfo(uri)?.globalScopeInfo.functionScopes.has(change === 'none' ? 'visit' : 'fresh'))
        })
    }

    it('parses identical text again after a session or analysis limit change', async () => {
        const root = await createTempWorkspace()
        const uri = await writeTextFile(path.join(root, 'visit.m'), 'function visit()\nend\n')
        mockMvm.feval.callsFake(async () => ({ result: [createRawCodeInfo('visit')] }))
        const session = sinon.stub(lifecycleManager, 'getEstablishedSessionRevision').returns('first')
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'ok')

        session.returns('second')
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'ok')
        assert.strictEqual(mockMvm.feval.callCount, 2)

        currentSettings = createSettings({ maxFileSizeForAnalysis: 100 })
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'ok')
        assert.strictEqual(mockMvm.feval.callCount, 3)

        currentSettings = createSettings({ maxFileSizeForAnalysis: 10 })
        assert.strictEqual((await indexer.indexFileFromDisk(uri)).status, 'skippedSizeLimit')
        assert.strictEqual(mockMvm.feval.callCount, 3)
    })

    it('drops a cached local disk record when the analysis limit shrinks', async () => {
        sinon.stub(lifecycleManager, 'isLocalSession').get(() => true)
        sinon.stub(lifecycleManager, 'getMatlabRelease').returns('R2026b')
        sinon.stub(lifecycleManager, 'getEstablishedSessionRevision').returns('1:1')
        const source = 'function visit()\n    callee();\nend\n'
        const uri = await writeTextFile(path.join(await createTempWorkspace(), 'visit.m'), source)
        currentSettings = createSettings({ maxFileSizeForAnalysis: source.length })
        assert.strictEqual((await indexer.ensureClosedFileIndexedFromDisk(uri)).status, 'ok')
        assert.ok(fileInfoIndex.hasCodeInfo(uri))

        currentSettings = createSettings({ maxFileSizeForAnalysis: source.length - 1 })
        assert.strictEqual((await indexer.ensureClosedFileIndexedFromDisk(uri)).status, 'skippedSizeLimit')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uri), false)
        sinon.assert.notCalled(mockMvm.feval)
    })

    it('enforces UTF-16 maxFileSizeForAnalysis with single BOM strip and CRLF normalization before MVM parsing', async () => {
        const root = await createTempWorkspace()
        // BOM (3 bytes) + CRLF (2 bytes -> 1 LF) + non-BMP 🚀 (4 bytes -> 2 UTF-16 units)
        // Normalized text: 's = "🚀";\n' -> length 10 UTF-16 units
        const rawBytes = Buffer.concat([
            Buffer.from([0xEF, 0xBB, 0xBF]),
            Buffer.from('s = "🚀";\r\n', 'utf8')
        ])
        const filePath = path.join(root, 'utf8_bom_crlf.m')
        const fileUri = await writeTextFile(filePath, rawBytes)

        let capturedCode: string | undefined
        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => {
            capturedCode = args[0]
            return { result: [createRawCodeInfo('utf8_bom_crlf')] }
        })

        // Limit = 9 (< 10 UTF-16 units) -> skipped BEFORE calling MVM
        currentSettings = createSettings({ maxFileSizeForAnalysis: 9 })
        const skippedRes = await indexer.indexFileFromDisk(fileUri)
        assert.strictEqual(skippedRes.status, 'skippedSizeLimit')
        assert.strictEqual(mockMvm.feval.callCount, 0)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(fileUri), false)
        assert.strictEqual(fileInfoIndex.getEntry(fileUri)?.status, 'skippedSizeLimit')

        // Limit = 10 (== 10 UTF-16 units, even though diskBytes == 16 > 10!) -> parsed with BOM stripped & LF normalized
        currentSettings = createSettings({ maxFileSizeForAnalysis: 10 })
        const okRes = await indexer.indexFileFromDisk(fileUri)
        assert.strictEqual(okRes.status, 'ok')
        assert.strictEqual(mockMvm.feval.callCount, 1)
        assert.strictEqual(capturedCode, 's = "🚀";\n')
        assert.strictEqual(capturedCode!.length, 10)
    })

    it('preserves files covered by an overlapping remaining folder when a subfolder is removed', async () => {
        const root = await createTempWorkspace()
        const sub = path.join(root, 'tests')
        const subFile = path.join(sub, 'testA.m')
        const subUri = await writeTextFile(subFile, 'function testA()\nend\n')

        workspaceFolders = [
            { uri: URI.file(root).toString(), name: 'root' },
            { uri: URI.file(sub).toString(), name: 'tests' }
        ]

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                filePath: fp,
                status: 'ok',
                codeData: createRawCodeInfo(path.basename(fp, '.m')),
                normalizedSource: `function ${path.basename(fp, '.m')}()\nend\n`,
                rawByteSha256: computeRawByteSha256(`function ${path.basename(fp, '.m')}()\nend\n`)
            })))]
        }))

        await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(fileInfoIndex.hasCodeInfo(subUri), true)

        // Remove overlapping subfolder while root remains
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]
        assert.ok(folderChangedCb != null)
        folderChangedCb({ added: [], removed: [{ uri: URI.file(sub).toString(), name: 'tests' }] })

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'complete')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(subUri), true)
    })

    it('handles ConfigurationManager ignoredPaths reset and undefined values cleanly without throwing', async () => {
        sinon.restore()
        const mockConnection: any = {
            ...getMockConnection(),
            onDidChangeConfiguration: (cb: any) => { configChangedCb = cb },
            workspace: {
                getWorkspaceFolders: sinon.stub().resolves([]),
                onDidChangeWorkspaceFolders: sinon.stub(),
                getConfiguration: sinon.stub()
            },
            client: {
                register: sinon.stub().resolves()
            }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })

        const { ConfigurationManager: ConfigClass } = await import('../../src/lifecycle/ConfigurationManager')
        const cfg = new ConfigClass()
        cfg.setup()

        const ignoredEvents: string[][] = []
        cfg.addSettingCallback('ignoredPaths', s => { ignoredEvents.push([...s.ignoredPaths]) })

        mockConnection.workspace.getConfiguration.resolves({
            indexWorkspace: true,
            ignoredPaths: ['build/**'],
            ignoredPathsBaseUri: 'file:///C:/repo'
        })
        const first = await cfg.getConfiguration()
        assert.deepStrictEqual(first.ignoredPaths, ['build/**'])
        assert.strictEqual(first.ignoredPathsBaseUri, 'file:///C:/repo')

        // Remove ignoredPaths and ignoredPathsBaseUri from client config -> must reset cleanly without throwing
        mockConnection.workspace.getConfiguration.resolves({
            indexWorkspace: true
        })
        assert.ok(configChangedCb != null)
        await configChangedCb({ settings: {} })
        const second = await cfg.getConfiguration()
        assert.deepStrictEqual(second.ignoredPaths, [])
        assert.strictEqual(second.ignoredPathsBaseUri, undefined)
        assert.deepStrictEqual(ignoredEvents, [[]])
    })

    it('surfaces rejected watched mutations instead of certifying stale complete state and allows clean retry (#2)', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'a.m')
        const uriA = await writeTextFile(fileA, 'function a()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                filePath: fp,
                status: 'ok',
                codeData: createRawCodeInfo(path.basename(fp, '.m')),
                normalizedSource: 'function a()\nend\n',
                rawByteSha256: computeRawByteSha256('function a()\nend\n')
            })))]
        }))

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        // Inject a failure inside watched-file mutation processing
        const indexFromDiskStub = sinon.stub(indexer, 'indexFileFromDisk').rejects(new Error('disk boom'))
        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: uriA, type: FileChangeType.Changed }]
        })

        // Barrier MUST NOT certify the old complete snapshot
        const afterFailure = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterFailure.state, 'failed')
        assert.match(afterFailure.error ?? '', /disk boom/)

        // Subsequent barrier cleanly retries full indexing and recovers
        indexFromDiskStub.restore()
        const recovered = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(recovered.state, 'complete')
    })

    it('reconciles authoritative open-document errors/fixes and preserves persistent discovery errors (#3)', async () => {
        const root = await createTempWorkspace()
        const missingFolder = path.join(root, 'nonexistent_folder')
        const goodFile = path.join(root, 'good.m')
        const uriGood = await writeTextFile(goodFile, 'function good()\nend\n')

        // Include a nonexistent workspace folder to induce a persistent discovery error
        workspaceFolders = [
            { uri: URI.file(root).toString(), name: 'root' },
            { uri: URI.file(missingFolder).toString(), name: 'missing' }
        ]

        let failOpenParse = false
        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo('good'),
                        normalizedSource: 'function good()\nend\n',
                        rawByteSha256: computeRawByteSha256('function good()\nend\n')
                    })))]
                }
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                if (failOpenParse) {
                    return { error: { msg: 'syntax error in open buffer' } }
                }
                return { result: [createRawCodeInfo('good')] }
            }
            return { result: [] }
        })

        const initial = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(initial.state, 'partial')
        assert.ok((initial.error ?? '').length > 0)

        // An unrelated successful watched update MUST NOT clear the persistent discovery error
        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: uriGood, type: FileChangeType.Changed }]
        })
        const afterWatched = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterWatched.state, 'partial')
        assert.ok((afterWatched.error ?? '').length > 0)

        // Now fix workspace folders so discovery succeeds cleanly -> complete
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]
        assert.ok(folderChangedCb != null)
        folderChangedCb({ added: [], removed: [{ uri: URI.file(missingFolder).toString(), name: 'missing' }] })
        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        // Break the open buffer -> workspace MUST downgrade to partial (never false complete!)
        failOpenParse = true
        const brokenDoc = TextDocument.create(uriGood, 'matlab', 1, 'function [broken')
        documentIndexer.handleDocumentOpened(brokenDoc)
        await documentIndexer.ensureDocumentIndexIsUpdated(brokenDoc)

        const whileBroken = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(whileBroken.state, 'partial')
        assert.strictEqual(whileBroken.failedFiles.length, 1)

        // Fix the open buffer -> workspace reconciles back to complete!
        failOpenParse = false
        const fixedDoc = TextDocument.create(uriGood, 'matlab', 2, 'function good()\nend\n')
        documentIndexer.handleDocumentChanged(fixedDoc, true)
        await documentIndexer.ensureDocumentIndexIsUpdated(fixedDoc)

        const afterFix = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterFix.state, 'complete')
        assert.strictEqual(afterFix.failedFiles.length, 0)
    })

    it('recovers cleanly to failed (never stuck in indexing) when runSingleFlightEnsure hits an unexpected rejection (#5)', async () => {
        const root = await createTempWorkspace()
        await writeTextFile(path.join(root, 'a.m'), 'function a()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        const conn = ClientConnection.getConnection() as any
        conn.workspace.getWorkspaceFolders.onFirstCall().rejects(new Error('transient RPC failure'))

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                filePath: fp,
                status: 'ok',
                codeData: createRawCodeInfo('a'),
                normalizedSource: 'function a()\nend\n',
                rawByteSha256: computeRawByteSha256('function a()\nend\n')
            })))]
        }))

        const first = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(first.state, 'failed')
        assert.match(first.error ?? '', /transient RPC failure/)

        // Next call MUST retry (not return perpetual 'indexing') and succeed
        const second = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(second.state, 'complete')
    })

    it('coordinates @Class sibling indexing inside flush & workspace barriers and pre-invalidates watched changes mid-run (#6)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@TrackedClass')
        const classdefPath = path.join(classDir, 'TrackedClass.m')
        const helperPath = path.join(classDir, 'helper.m')
        const classdefUri = await writeTextFile(classdefPath, 'classdef TrackedClass\nend\n')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveSiblingBatch!: () => void
        let siblingBatchStarted = false
        const classdefRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([{ name: 'TrackedClass', range: [0, 9, 0, 21] }]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                classScope: {
                    declarationNameId: { name: 'TrackedClass', range: [0, 9, 0, 21] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: makeMdaCell([]),
                    propertiesBlocks: makeMdaCell([]),
                    enumerationsBlocks: makeMdaCell([]),
                    methodsBlocks: makeMdaCell([]),
                    eventsBlocks: makeMdaCell([]),
                    properties: makeMdaCell([]),
                    enumerations: makeMdaCell([]),
                    nestedScopes: makeMdaCell([])
                },
                functionScopes: makeMdaCell([])
            }
        }
        const helperRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                functionScopes: makeMdaCell([{
                    declarationNameId: { name: 'helper', range: [0, 9, 0, 15] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: makeMdaCell([]),
                    variableReferences: makeMdaCell([]),
                    functionOrUnboundReferences: makeMdaCell([]),
                    globals: makeMdaCell([]),
                    nestedScopes: makeMdaCell([]),
                    inputArgs: makeMdaCell([]),
                    outputArgs: makeMdaCell([]),
                    argumentsBlocks: makeMdaCell([])
                }])
            }
        }

        mockMvm.feval.callsFake((fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                return Promise.resolve({ result: [classdefRaw] })
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                const filePaths: string[] = args[0].mwdata
                if (!siblingBatchStarted) {
                    siblingBatchStarted = true
                    return new Promise(resolve => {
                        resolveSiblingBatch = () => resolve({
                            result: [makeMdaCell(filePaths.map(fp => ({
                                filePath: fp,
                                status: 'ok',
                                codeData: helperRaw,
                                normalizedSource: 'function helper()\nend\n',
                                rawByteSha256: computeRawByteSha256('function helper()\nend\n')
                            })))]
                        })
                    })
                }
                return Promise.resolve({
                    result: [makeMdaCell(filePaths.map(fp => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: helperRaw,
                        normalizedSource: 'function helper()\nend\n',
                        rawByteSha256: computeRawByteSha256('function helper()\nend\n')
                    })))]
                })
            }
            return Promise.resolve({ result: [] })
        })

        const classdefDoc = TextDocument.create(classdefUri, 'matlab', 1, 'classdef TrackedClass\nend\n')
        documentIndexer.handleDocumentOpened(classdefDoc)

        // Wait until tracked sibling batch is in flight
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(siblingBatchStarted, true)

        let flushDone = false
        const flushPromise = documentIndexer.ensureDocumentIndexIsUpdated(classdefDoc).then(() => { flushDone = true })
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(flushDone, false, 'Open-document flush must wait for tracked @Class sibling indexing')

        resolveSiblingBatch()
        await flushPromise
        assert.strictEqual(flushDone, true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)
    })

    it('ignores late ENOENT and read errors from close-triggered disk re-index after immediate reopen (#7)', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'reopen_race.m')
        const uriA = await writeTextFile(fileA, 'function reopen_race()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo('reopen_race'),
                        normalizedSource: 'function reopen_race()\nend\n',
                        rawByteSha256: computeRawByteSha256('function reopen_race()\nend\n')
                    })))]
                }
            }
            return { result: [createRawCodeInfo('reopen_race')] }
        })

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        // Open, then delete on disk, start close-reindex whose read fails ENOENT AFTER immediate reopen
        const doc1 = TextDocument.create(uriA, 'matlab', 1, 'function reopen_race()\nend\n')
        documentIndexer.handleDocumentOpened(doc1)
        await documentIndexer.ensureDocumentIndexIsUpdated(doc1)

        await fs.rm(fileA)
        const closePromise = documentIndexer.handleDocumentClosed(uriA)
        const docReopen = TextDocument.create(uriA, 'matlab', 1, 'function reopen_race()\nend\n')
        documentIndexer.handleDocumentOpened(docReopen)

        const closeResult = await closePromise
        await documentIndexer.ensureDocumentIndexIsUpdated(docReopen)

        assert.strictEqual(closeResult.status, 'stale')
        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'complete')
        assert.strictEqual(state.eligibleFileKeys.has(canonicalFileKey(uriA)), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uriA), true)
    })

    it('stores normalizedSourceText on closed batch commits matching open-document normalization (#9)', async () => {
        const root = await createTempWorkspace()
        const filePath = path.join(root, 'parity.m')
        const expectedNormalized = 's = "🚀";\ntargetCall();\n'
        const rawBytes = Buffer.concat([
            Buffer.from([0xEF, 0xBB, 0xBF]),
            Buffer.from('s = "🚀";\r\ntargetCall();\r\n', 'utf8')
        ])
        const fileUri = await writeTextFile(filePath, rawBytes)
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell([{
                        filePath: args[0].mwdata[0],
                        status: 'ok',
                        codeData: createRawCodeInfo('parity'),
                        normalizedSource: expectedNormalized,
                        rawByteSha256: computeRawByteSha256(rawBytes)
                    }])]
                }
            }
            return { result: [createRawCodeInfo('parity')] }
        })

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')
        const closedNormalized = fileInfoIndex.getEntry(fileUri)?.normalizedSourceText
        assert.strictEqual(closedNormalized, expectedNormalized)

        // Open same BOM+CRLF+non-BMP text -> open normalizedSourceText must match closed batch byte-for-byte
        const openDoc = TextDocument.create(fileUri, 'matlab', 1, '\uFEFFs = "🚀";\r\ntargetCall();\r\n')
        documentIndexer.handleDocumentOpened(openDoc)
        await documentIndexer.ensureDocumentIndexIsUpdated(openDoc)
        assert.strictEqual(fileInfoIndex.getEntry(fileUri)?.normalizedSourceText, closedNormalized)
    })

    it('cancels and supersedes the active run epoch on ensureWorkspaceIndexed timeout, rejecting late commits (#11)', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'slow.m')
        const uriA = await writeTextFile(fileA, 'function slow()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveSlowBatch!: () => void
        let batchCalls = 0
        mockMvm.feval.callsFake((_fn: string, _nargout: number, args: any[]) => {
            batchCalls += 1
            const fp = args[0].mwdata[0]
            if (batchCalls === 1) {
                return new Promise(resolve => {
                    resolveSlowBatch = () => resolve({
                        result: [makeMdaCell([{
                            filePath: fp,
                            status: 'ok',
                            codeData: createRawCodeInfo('slow_late'),
                            normalizedSource: 'function slow_late()\nend\n',
                            rawByteSha256: computeRawByteSha256('function slow_late()\nend\n')
                        }])]
                    })
                })
            }
            return Promise.resolve({
                result: [makeMdaCell([{
                    filePath: fp,
                    status: 'ok',
                    codeData: createRawCodeInfo('slow_fresh'),
                    normalizedSource: 'function slow_fresh()\nend\n',
                    rawByteSha256: computeRawByteSha256('function slow_fresh()\nend\n')
                }])]
            })
        })

        await assert.rejects(
            async () => { await workspaceIndexer.ensureWorkspaceIndexed(25) },
            /timed out/
        )
        assert.strictEqual(workspaceIndexer.getState().state, 'failed')

        // Late batch resolves AFTER timeout -> MUST be rejected (not committed, state remains failed)
        resolveSlowBatch()
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(fileInfoIndex.hasCodeInfo(uriA), false)
        assert.strictEqual(workspaceIndexer.getState().state, 'failed')

        // Explicit retry starts a fresh run and succeeds
        const retryState = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(retryState.state, 'complete')
        assert.strictEqual(fileInfoIndex.getCodeInfo(uriA)?.globalScopeInfo.functionScopes.has('slow_fresh'), true)
    })

    it('invalidates closed-file generation on watched change arriving mid-run so stale direct indexFile cannot commit (#6)', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'race.m')
        const uriA = await writeTextFile(fileA, 'function race_v1()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveBatch!: () => void
        let batchCalls = 0
        mockMvm.feval.callsFake((_fn: string, _nargout: number, args: any[]) => {
            batchCalls += 1
            const fp = args[0].mwdata[0]
            if (batchCalls === 1) {
                return new Promise(resolve => {
                    resolveBatch = () => resolve({
                        result: [makeMdaCell([{
                            filePath: fp,
                            status: 'ok',
                            codeData: createRawCodeInfo('race_v1'),
                            normalizedSource: 'function race_v1()\nend\n',
                            rawByteSha256: computeRawByteSha256('function race_v1()\nend\n')
                        }])]
                    })
                })
            }
            return Promise.resolve({
                result: [makeMdaCell([{
                    filePath: fp,
                    status: 'ok',
                    codeData: createRawCodeInfo('race_v2'),
                    normalizedSource: 'function race_v2()\nend\n',
                    rawByteSha256: computeRawByteSha256('function race_v2()\nend\n')
                }])]
            })
        })

        // Capture a closed disk token BEFORE the mid-run watched change
        const staleToken = fileInfoIndex.beginDiskIndex(uriA)
        assert.ok(staleToken != null)

        const ensurePromise = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 20))

        // Watched change arrives while currentState === 'indexing' -> MUST bump closed generation immediately
        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: uriA, type: FileChangeType.Changed }]
        })

        // Stale direct commit using pre-change token MUST be rejected even before the full run settles
        assert.strictEqual(fileInfoIndex.commitCodeInfo(uriA, createRawCodeInfo('staleDirect'), staleToken), null)

        resolveBatch()
        const finalState = await ensurePromise
        assert.strictEqual(finalState.state, 'complete')
        assert.strictEqual(fileInfoIndex.getCodeInfo(uriA)?.globalScopeInfo.functionScopes.has('race_v2'), true)
    })

    it('rejects ok batch items missing normalizedSource while accepting empty string normalizedSource (re-review #8)', async () => {
        const root = await createTempWorkspace()
        const emptyPath = path.join(root, 'empty.m')
        const badPath = path.join(root, 'missing_src.m')
        const emptyUri = await writeTextFile(emptyPath, '')
        const badUri = await writeTextFile(badPath, 'function missing_src()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => {
                if (path.basename(fp) === 'empty.m') {
                    return { filePath: fp, status: 'ok', codeData: createRawCodeInfo('empty'), normalizedSource: '', rawByteSha256: computeRawByteSha256('') }
                }
                return { filePath: fp, status: 'ok', codeData: createRawCodeInfo('missing_src'), rawByteSha256: computeRawByteSha256('function missing_src()\nend\n') }
            }))]
        }))

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'partial')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(emptyUri), true)
        assert.strictEqual(fileInfoIndex.getEntry(emptyUri)?.normalizedSourceText, '')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(badUri), false)
        assert.strictEqual(fileInfoIndex.getEntry(badUri)?.status, 'error')
    })

    it('evicts descendants when deleting a directory whose name ends in .m (re-review #7)', async () => {
        const root = await createTempWorkspace()
        const dotMDir = path.join(root, 'generated.m')
        const helperPath = path.join(dotMDir, 'helper.m')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                filePath: fp,
                status: 'ok',
                codeData: createRawCodeInfo('helper'),
                normalizedSource: 'function helper()\nend\n',
                rawByteSha256: computeRawByteSha256('function helper()\nend\n')
            })))]
        }))

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)

        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: URI.file(dotMDir).toString(), type: FileChangeType.Deleted }]
        })

        const afterDelete = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterDelete.eligibleFileKeys.has(canonicalFileKey(helperUri)), false)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)
    })

    it('cancels barrier across deferred configuration/pending-mutation windows on timeout (re-review #4)', async () => {
        const root = await createTempWorkspace()
        await writeTextFile(path.join(root, 'a.m'), 'function a()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        // Defer getConfiguration() so timeout fires BEFORE activeRunEpoch or indexFolders ever starts
        let resolveCfg!: (s: Settings) => void
        let cfgCalls = 0
        ;(ConfigurationManager.getConfiguration as sinon.SinonStub).callsFake(() => {
            cfgCalls += 1
            if (cfgCalls === 1) {
                return new Promise<Settings>(resolve => { resolveCfg = resolve })
            }
            return Promise.resolve(currentSettings)
        })

        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => ({
            result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                filePath: fp,
                status: 'ok',
                codeData: createRawCodeInfo('a'),
                normalizedSource: 'function a()\nend\n',
                rawByteSha256: computeRawByteSha256('function a()\nend\n')
            })))]
        }))

        await assert.rejects(
            async () => { await workspaceIndexer.ensureWorkspaceIndexed(25) },
            /timed out/
        )
        assert.strictEqual(workspaceIndexer.getState().state, 'failed')

        // Now resolve deferred config -> timed-out barrier MUST exit without calling indexFolders or overwriting failed
        resolveCfg(currentSettings)
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(mockMvm.feval.callCount, 0)
        assert.strictEqual(workspaceIndexer.getState().state, 'failed')

        // Subsequent explicit call retries cleanly and succeeds
        const recovered = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(recovered.state, 'complete')
    })

    it('retries cancelled @Class sibling indexing and persists sibling discovery errors (re-review #2a/#2b/#2c)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@RetryClass')
        const helperPath = path.join(classDir, 'helper.m')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        const otherPath = path.join(root, 'other.m')
        const otherUri = await writeTextFile(otherPath, 'function other()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo(path.basename(fp, '.m')),
                        normalizedSource: 'function x()\nend\n',
                        rawByteSha256: computeRawByteSha256('function x()\nend\n')
                    })))]
                }
            }
            return { result: [createRawCodeInfo('x')] }
        })

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        // Simulate cancellation on first sibling pass via an unrelated watched deletion, then success with discoveryError on second pass
        let siblingCalls = 0
        const indexFoldersStub = sinon.stub(indexer, 'indexFolders').callsFake(async (folders, opts) => {
            siblingCalls += 1
            if (siblingCalls === 1) {
                // Trigger unrelated watched deletion mid-sibling-pass -> cancels epoch synchronously
                void workspaceIndexer.handleDidChangeWatchedFiles({
                    changes: [{ uri: otherUri, type: FileChangeType.Deleted }]
                })
                assert.strictEqual(opts?.isRunActive?.(), false, 'Deletion must advance epoch synchronously before await')
                return {
                    status: 'cancelled',
                    indexedFiles: [],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set(),
                    discoveryErrors: []
                }
            }
            return {
                status: 'partial',
                indexedFiles: [helperUri],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys: new Set([canonicalFileKey(helperUri)]),
                discoveryErrors: ['EACCES reading @RetryClass/sub']
            }
        })

        await workspaceIndexer.indexClassFolderSiblings(URI.file(classDir).toString())
        assert.strictEqual(siblingCalls, 2, 'Cancelled sibling indexing must retry against stable epoch')
        indexFoldersStub.restore()

        const state = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(state.state, 'partial', 'Sibling discovery error must persist into workspace state')
        assert.match(state.error ?? '', /EACCES reading @RetryClass\/sub/)
    })

    it('avoids circular wait when @Class sibling coordination starts during an active covering workspace run and rejects on failed joined run (final review #1)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@CycleClass')
        const classdefPath = path.join(classDir, 'CycleClass.m')
        const helperPath = path.join(classDir, 'helper.m')
        const classdefUri = await writeTextFile(classdefPath, 'classdef CycleClass\nend\n')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        const classdefRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([{ name: 'CycleClass', range: [0, 9, 0, 19] }]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                classScope: {
                    declarationNameId: { name: 'CycleClass', range: [0, 9, 0, 19] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: makeMdaCell([]),
                    propertiesBlocks: makeMdaCell([]),
                    enumerationsBlocks: makeMdaCell([]),
                    methodsBlocks: makeMdaCell([]),
                    eventsBlocks: makeMdaCell([]),
                    properties: makeMdaCell([]),
                    enumerations: makeMdaCell([]),
                    nestedScopes: makeMdaCell([])
                },
                functionScopes: makeMdaCell([])
            }
        }

        let resolveFullBatch!: () => void
        let batchCallCount = 0
        mockMvm.feval.callsFake((fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                return Promise.resolve({ result: [classdefRaw] })
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                batchCallCount += 1
                const filePaths: string[] = args[0].mwdata
                if (batchCallCount === 1) {
                    return new Promise(resolve => {
                        resolveFullBatch = () => resolve({
                            result: [makeMdaCell(filePaths.map(fp => ({
                                filePath: fp,
                                status: 'ok',
                                codeData: path.basename(fp) === 'CycleClass.m' ? classdefRaw : createRawCodeInfo(path.basename(fp, '.m')),
                                normalizedSource: `function ${path.basename(fp, '.m')}()\nend\n`,
                                rawByteSha256: computeRawByteSha256(`function ${path.basename(fp, '.m')}()\nend\n`)
                            })))]
                        })
                    })
                }
                return new Promise(resolve => {
                    resolveFullBatch = () => resolve({ error: { msg: 'MVM crashed during covering batch' } })
                })
            }
            return Promise.resolve({ result: [] })
        })

        // 1. Start full workspace indexing -> enters state === 'indexing'
        const fullRunPromise = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(workspaceIndexer.getState().state, 'indexing')

        // Open @CycleClass/CycleClass.m WHILE covering full run is active -> triggers indexClassFolderSiblings via DocumentIndexer
        const classdefDoc = TextDocument.create(classdefUri, 'matlab', 1, 'classdef CycleClass\nend\n')
        documentIndexer.handleDocumentOpened(classdefDoc)
        await new Promise(resolve => setTimeout(resolve, 15))
        const docFlushPromise = documentIndexer.ensureDocumentIndexIsUpdated(classdefDoc)

        resolveFullBatch()
        const [fullState, docFlushed] = await Promise.all([fullRunPromise, docFlushPromise])
        assert.strictEqual(fullState.state, 'complete')
        assert.strictEqual(docFlushed, true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(classdefUri), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)

        // 2. A failed joined covering workspace run MUST reject indexClassFolderSiblings (never silent success)
        workspaceIndexer.handleMatlabDisconnected()
        const failingFullRun = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(workspaceIndexer.getState().state, 'indexing')

        const failedSiblingJoin = workspaceIndexer.indexClassFolderSiblings(URI.file(classDir).toString())
        resolveFullBatch()
        const failedState = await failingFullRun
        assert.strictEqual(failedState.state, 'failed')
        await assert.rejects(async () => { await failedSiblingJoin }, /MVM crashed during covering batch/)
    })

    it('converges without deadlock when a full workspace run starts between standalone @Class sibling retry passes (final review #1)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@BetweenRetry')
        const helperPath = path.join(classDir, 'helper.m')
        const otherPath = path.join(root, 'other.m')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        const otherUri = await writeTextFile(otherPath, 'function other()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveSiblingPass1!: () => void
        let siblingPassCount = 0
        let fullRunCount = 0
        const indexFoldersStub = sinon.stub(indexer, 'indexFolders').callsFake(async (folders, opts) => {
            const isSiblingCall = folders.length === 1 && canonicalFileKey(folders[0]) === canonicalFileKey(classDir)
            if (isSiblingCall) {
                siblingPassCount += 1
                if (siblingPassCount === 1) {
                    return await new Promise(resolve => {
                        resolveSiblingPass1 = () => resolve({
                            status: opts?.isRunActive?.() === false ? 'cancelled' : 'complete',
                            indexedFiles: [],
                            failedFiles: [],
                            skippedFiles: [],
                            discoveredFileKeys: new Set(),
                            discoveryErrors: []
                        })
                    })
                }
                return {
                    status: 'complete',
                    indexedFiles: [helperUri],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set([canonicalFileKey(helperUri)]),
                    discoveryErrors: []
                }
            }

            fullRunCount += 1
            return {
                status: 'complete',
                indexedFiles: [helperUri, otherUri],
                failedFiles: [],
                skippedFiles: [],
                discoveredFileKeys: new Set([canonicalFileKey(helperUri), canonicalFileKey(otherUri)]),
                discoveryErrors: []
            }
        })

        // Start standalone sibling indexing (tracked in pendingMutations)
        const siblingPromise = workspaceIndexer.indexClassFolderSiblings(URI.file(classDir).toString())
        await new Promise(resolve => setImmediate(resolve))
        assert.strictEqual(siblingPassCount, 1)

        // Mutate epoch synchronously (cancelling sibling pass 1) and start a full workspace run BEFORE pass 2 runs
        void workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: otherUri, type: FileChangeType.Deleted }]
        })
        const fullRunPromise = workspaceIndexer.ensureWorkspaceIndexed()

        // Release pass 1 -> sibling task MUST continue its own retry loop (NOT switch to awaiting activeIndexPromise)
        resolveSiblingPass1()

        const [, fullState] = await Promise.all([siblingPromise, fullRunPromise])
        indexFoldersStub.restore()

        assert.strictEqual(siblingPassCount, 2, 'Standalone sibling task must retry on its own loop')
        assert.strictEqual(fullRunCount, 1, 'Full workspace run must proceed cleanly once sibling task settles')
        assert.strictEqual(fullState.state, 'complete')
    })

    it('keeps multi-caller timeouts idempotent so a second expired timer cannot cancel a newer retry (final review #3)', async () => {
        const root = await createTempWorkspace()
        const fileA = path.join(root, 'multi_timer.m')
        const uriA = await writeTextFile(fileA, 'function multi_timer()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveFirst!: () => void
        let resolveRetry!: () => void
        let batchCalls = 0
        mockMvm.feval.callsFake((_fn: string, _nargout: number, args: any[]) => {
            batchCalls += 1
            const fp = args[0].mwdata[0]
            if (batchCalls === 1) {
                return new Promise(resolve => {
                    resolveFirst = () => resolve({
                        result: [makeMdaCell([{
                            filePath: fp,
                            status: 'ok',
                            codeData: createRawCodeInfo('v1_late'),
                            normalizedSource: 'function v1_late()\nend\n',
                            rawByteSha256: computeRawByteSha256('function v1_late()\nend\n')
                        }])]
                    })
                })
            }
            return new Promise(resolve => {
                resolveRetry = () => resolve({
                    result: [makeMdaCell([{
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo('v2_retry'),
                        normalizedSource: 'function v2_retry()\nend\n',
                        rawByteSha256: computeRawByteSha256('function v2_retry()\nend\n')
                    }])]
                })
            })
        })

        // Two callers share the SAME deferred barrier with different timeouts (20ms vs 80ms)
        const caller1 = workspaceIndexer.ensureWorkspaceIndexed(20)
        const caller2 = workspaceIndexer.ensureWorkspaceIndexed(80)

        await assert.rejects(async () => { await caller1 }, /timed out/)

        // Start a retry BEFORE caller2's 80ms timer expires
        const retryPromise = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.strictEqual(batchCalls, 2)

        // Wait for caller2's 80ms timer to expire -> caller2 rejects, MUST NOT cancel or overwrite retry!
        await assert.rejects(async () => { await caller2 }, /timed out/)

        resolveFirst()
        resolveRetry()
        const retryState = await retryPromise
        assert.strictEqual(retryState.state, 'complete')
        assert.strictEqual(fileInfoIndex.getCodeInfo(uriA)?.globalScopeInfo.functionScopes.has('v2_retry'), true)
    })

    it('settles close, open task, and covering run without deadlock when closing an @Class document mid-run (round 4 #1)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@CloseCycle')
        const classdefPath = path.join(classDir, 'CloseCycle.m')
        const helperPath = path.join(classDir, 'helper.m')
        const classdefUri = await writeTextFile(classdefPath, 'classdef CloseCycle\nend\n')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        const classdefRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([{ name: 'CloseCycle', range: [0, 9, 0, 19] }]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                classScope: {
                    declarationNameId: { name: 'CloseCycle', range: [0, 9, 0, 19] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: makeMdaCell([]),
                    propertiesBlocks: makeMdaCell([]),
                    enumerationsBlocks: makeMdaCell([]),
                    methodsBlocks: makeMdaCell([]),
                    eventsBlocks: makeMdaCell([]),
                    properties: makeMdaCell([]),
                    enumerations: makeMdaCell([]),
                    nestedScopes: makeMdaCell([])
                },
                functionScopes: makeMdaCell([])
            }
        }

        let resolveFirstBatch!: () => void
        let batchCount = 0
        mockMvm.feval.callsFake((fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                return Promise.resolve({ result: [classdefRaw] })
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                const filePaths: string[] = args[0].mwdata
                // Single-file close-to-disk parse for CloseCycle.m
                if (filePaths.length === 1 && path.basename(filePaths[0]) === 'CloseCycle.m') {
                    return Promise.resolve({
                        result: [makeMdaCell([{
                            filePath: filePaths[0],
                            status: 'ok',
                            codeData: classdefRaw,
                            normalizedSource: 'classdef CloseCycle\nend\n',
                            rawByteSha256: computeRawByteSha256('classdef CloseCycle\nend\n')
                        }])]
                    })
                }
                batchCount += 1
                if (batchCount === 1) {
                    return new Promise(resolve => {
                        resolveFirstBatch = () => resolve({
                            result: [makeMdaCell(filePaths.map(fp => ({
                                filePath: fp,
                                status: 'ok',
                                codeData: path.basename(fp) === 'CloseCycle.m' ? classdefRaw : createRawCodeInfo('helper'),
                                normalizedSource: path.basename(fp) === 'CloseCycle.m' ? 'classdef CloseCycle\nend\n' : 'function helper()\nend\n',
                                rawByteSha256: computeRawByteSha256(path.basename(fp) === 'CloseCycle.m' ? 'classdef CloseCycle\nend\n' : 'function helper()\nend\n')
                            })))]
                        })
                    })
                }
                return Promise.resolve({
                    result: [makeMdaCell(filePaths.map(fp => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: path.basename(fp) === 'CloseCycle.m' ? classdefRaw : createRawCodeInfo('helper'),
                        normalizedSource: path.basename(fp) === 'CloseCycle.m' ? 'classdef CloseCycle\nend\n' : 'function helper()\nend\n',
                        rawByteSha256: computeRawByteSha256(path.basename(fp) === 'CloseCycle.m' ? 'classdef CloseCycle\nend\n' : 'function helper()\nend\n')
                    })))]
                })
            }
            return Promise.resolve({ result: [] })
        })

        // 1. Start a deferred covering full workspace run
        const fullRunPromise = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.strictEqual(workspaceIndexer.getState().state, 'indexing')

        // 2. Open @CloseCycle/CloseCycle.m -> starts open task that joins activeIndexPromise
        const classdefDoc = TextDocument.create(classdefUri, 'matlab', 1, 'classdef CloseCycle\nend\n')
        documentIndexer.handleDocumentOpened(classdefDoc)
        await new Promise(resolve => setTimeout(resolve, 15))
        const openFlushPromise = documentIndexer.ensureDocumentIndexIsUpdated(classdefDoc)

        // 3. Close @CloseCycle/CloseCycle.m WHILE covering run & joined open task are both active:
        //    close-to-disk parses CloseCycle.m and reaches classSiblingCoordinator({ insidePendingMutation: true })
        const closePromise = documentIndexer.handleDocumentClosed(classdefUri)
        const closeResult = await closePromise
        assert.strictEqual(closeResult.status, 'ok')

        // 4. Release the covering run -> covering run, close mutation, and open task MUST all settle without deadlock
        resolveFirstBatch()
        const [fullState] = await Promise.all([fullRunPromise, openFlushPromise])
        assert.strictEqual(fullState.state, 'complete')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(classdefUri), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true)
    })

    it('returns immutable timeout snapshot to cancelled barrier callers and evicts stale joined sibling waiters for retry (round 4 #2 & #4)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@TimeoutClass')
        const classdefPath = path.join(classDir, 'TimeoutClass.m')
        const helperPath = path.join(classDir, 'helper.m')
        await writeTextFile(classdefPath, 'classdef TimeoutClass\nend\n')
        await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        let resolveRun1!: () => void
        let resolveRun2!: () => void
        let batchCalls = 0
        mockMvm.feval.callsFake((_fn: string, _nargout: number, args: any[]) => {
            batchCalls += 1
            const filePaths: string[] = args[0].mwdata
            if (batchCalls === 1) {
                return new Promise(resolve => {
                    resolveRun1 = () => resolve({
                        result: [makeMdaCell(filePaths.map(fp => ({
                            filePath: fp,
                            status: 'ok',
                            codeData: createRawCodeInfo(path.basename(fp, '.m')),
                            normalizedSource: 'function x()\nend\n',
                            rawByteSha256: computeRawByteSha256('function x()\nend\n')
                        })))]
                    })
                })
            }
            return new Promise(resolve => {
                resolveRun2 = () => resolve({
                    result: [makeMdaCell(filePaths.map(fp => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo(path.basename(fp, '.m')),
                        normalizedSource: 'function x()\nend\n',
                        rawByteSha256: computeRawByteSha256('function x()\nend\n')
                    })))]
                })
            })
        })

        // Two timed callers and an untimed caller share the deferred run with a sibling waiter.
        const untimedCaller = workspaceIndexer.ensureWorkspaceIndexed()
        const timedCaller = workspaceIndexer.ensureWorkspaceIndexed(40)
        const joinedCaller = workspaceIndexer.ensureWorkspaceIndexed(5000)
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.strictEqual(workspaceIndexer.getState().state, 'indexing')

        const oldJoinedSibling = workspaceIndexer.indexClassFolderSiblings(URI.file(classDir).toString())

        // Wait for Run 1 timeout -> timed caller AND old joined sibling waiter BOTH reject immediately
        await assert.rejects(timedCaller, WorkspaceIndexTimeoutError)
        await assert.rejects(async () => { await oldJoinedSibling }, /timed out/)

        // Start deferred Retry Run 2 while Run 1 is STILL pending
        const retryRunPromise = workspaceIndexer.ensureWorkspaceIndexed()
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.strictEqual(batchCalls, 2)
        assert.strictEqual(workspaceIndexer.getState().state, 'indexing')

        // New sibling request for the SAME folder MUST join Retry Run 2 (not the obsolete Run 1 waiter)
        const newJoinedSibling = workspaceIndexer.indexClassFolderSiblings(URI.file(classDir).toString())

        // Release old Run 1 while Retry Run 2 is STILL indexing -> untimedCaller MUST receive Run 1's timeout failure, NOT 'indexing'
        resolveRun1()
        const untimedState = await untimedCaller
        await assert.rejects(joinedCaller, WorkspaceIndexTimeoutError)
        assert.strictEqual(untimedState.state, 'failed')
        assert.match(untimedState.error ?? '', /timed out/)

        // Complete Retry Run 2 -> both Retry Run 2 and the new sibling waiter settle cleanly
        resolveRun2()
        const [retryState] = await Promise.all([retryRunPromise, newJoinedSibling])
        assert.strictEqual(retryState.state, 'complete')
    })

    it('completes close-triggered @Class sibling indexing via standalone task even when covering barrier exits idle or failed (round 5 #1)', async () => {
        const root = await createTempWorkspace()
        const classDir = path.join(root, '@CloseStandalone')
        const classdefPath = path.join(classDir, 'CloseStandalone.m')
        const helperPath = path.join(classDir, 'helper.m')
        const classdefUri = await writeTextFile(classdefPath, 'classdef CloseStandalone\nend\n')
        const helperUri = await writeTextFile(helperPath, 'function helper()\nend\n')
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        const classdefRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([{ name: 'CloseStandalone', range: [0, 9, 0, 24] }]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                classScope: {
                    declarationNameId: { name: 'CloseStandalone', range: [0, 9, 0, 24] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    baseClasses: makeMdaCell([]),
                    propertiesBlocks: makeMdaCell([]),
                    enumerationsBlocks: makeMdaCell([]),
                    methodsBlocks: makeMdaCell([]),
                    eventsBlocks: makeMdaCell([]),
                    properties: makeMdaCell([]),
                    enumerations: makeMdaCell([]),
                    nestedScopes: makeMdaCell([])
                },
                functionScopes: makeMdaCell([])
            }
        }
        const helperRaw: any = {
            package: '',
            sections: makeMdaCell([]),
            classReferences: makeMdaCell([]),
            conditionalBlocks: makeMdaCell([]),
            hasClassInfo: true,
            classDefFolder: classDir,
            globalScope: {
                variableDefinitions: makeMdaCell([]),
                variableReferences: makeMdaCell([]),
                functionOrUnboundReferences: makeMdaCell([]),
                globals: makeMdaCell([]),
                functionScopes: makeMdaCell([{
                    declarationNameId: { name: 'helper', range: [0, 9, 0, 15] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: makeMdaCell([]),
                    variableReferences: makeMdaCell([]),
                    functionOrUnboundReferences: makeMdaCell([]),
                    globals: makeMdaCell([]),
                    nestedScopes: makeMdaCell([]),
                    inputArgs: makeMdaCell([]),
                    outputArgs: makeMdaCell([]),
                    argumentsBlocks: makeMdaCell([])
                }])
            }
        }

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromDocument') {
                return { result: [classdefRaw] }
            }
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                const filePaths: string[] = args[0].mwdata
                return {
                    result: [makeMdaCell(filePaths.map(fp => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: path.basename(fp) === 'CloseStandalone.m' ? classdefRaw : helperRaw,
                        normalizedSource: path.basename(fp) === 'CloseStandalone.m' ? 'classdef CloseStandalone\nend\n' : 'function helper()\nend\n',
                        rawByteSha256: computeRawByteSha256(path.basename(fp) === 'CloseStandalone.m' ? 'classdef CloseStandalone\nend\n' : 'function helper()\nend\n')
                    })))]
                }
            }
            return { result: [] }
        })

        // Case A: Covering barrier exits 'idle' (indexWorkspace flipped to false while close is pending)
        // Seed cachedWorkspaceFolderUris, then open doc and clear helper so we verify standalone close re-indexes helper
        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')
        fileInfoIndex.deleteFile(helperUri)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)

        const doc = TextDocument.create(classdefUri, 'matlab', 1, 'classdef CloseStandalone\nend\n')
        documentIndexer.handleDocumentOpened(doc)
        await documentIndexer.ensureDocumentIndexIsUpdated(doc)
        fileInfoIndex.deleteFile(helperUri)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)

        // Disable workspace indexing before triggering ensureWorkspaceIndexed + close concurrently
        currentSettings = createSettings({ indexWorkspace: false })
        workspaceIndexer.handleMatlabDisconnected()
        const idleBarrierPromise = workspaceIndexer.ensureWorkspaceIndexed()
        const closePromiseA = documentIndexer.handleDocumentClosed(classdefUri)

        const [idleState, closeResA] = await Promise.all([idleBarrierPromise, closePromiseA])
        assert.strictEqual(idleState.state, 'idle')
        assert.strictEqual(closeResA.status, 'ok')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true, 'Close-triggered standalone sibling task must index helper even when barrier exits idle')

        // Case B: Covering barrier exits 'failed' via lastMutationError while @Class close is pending -> siblings still index & no cycle forms
        currentSettings = createSettings({ indexWorkspace: true })
        workspaceIndexer.handleMatlabDisconnected()
        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')

        const docB = TextDocument.create(classdefUri, 'matlab', 2, 'classdef CloseStandalone\nend\n')
        documentIndexer.handleDocumentOpened(docB)
        await documentIndexer.ensureDocumentIndexIsUpdated(docB)
        fileInfoIndex.deleteFile(helperUri)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), false)

        // Inject a failing watched-file mutation so lastMutationError makes the covering barrier exit 'failed' before indexing
        const cfgStub = ConfigurationManager.getConfiguration as sinon.SinonStub
        let failOnce = true
        cfgStub.callsFake(async () => {
            if (failOnce) {
                failOnce = false
                throw new Error('config read failure during watched mutation')
            }
            return { ...currentSettings }
        })
        const failingWatched = workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: classdefUri, type: FileChangeType.Changed }]
        })
        await failingWatched

        const failedBarrierPromise = workspaceIndexer.ensureWorkspaceIndexed()
        const closePromiseB = documentIndexer.handleDocumentClosed(classdefUri)

        const [failedState, closeResB] = await Promise.all([failedBarrierPromise, closePromiseB])
        assert.strictEqual(failedState.state, 'failed')
        assert.strictEqual(closeResB.status, 'ok')
        assert.strictEqual(fileInfoIndex.hasCodeInfo(helperUri), true, 'Close-triggered standalone sibling task must complete even when barrier exits failed via lastMutationError')
    })

    it('normalizes configurable workspaceIndexTimeoutMs with explicit override precedence', async () => {
        const mockConnection: any = {
            ...getMockConnection(),
            client: { register: sinon.stub().resolves() },
            onDidChangeConfiguration: sinon.stub(),
            workspace: { getConfiguration: sinon.stub() }
        }
        ClientConnection._setConnection(mockConnection)
        ClientCapabilitiesManager.initialize({ workspace: { configuration: true } })

        const { ConfigurationManager: ConfigClass } = await import('../../src/lifecycle/ConfigurationManager')
        const cfg = new ConfigClass()
        cfg.setup()

        assert.strictEqual(DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS, 180_000)
        assert.strictEqual(resolveWorkspaceIndexTimeoutMs(500, 90_000), 500)
        assert.strictEqual(resolveWorkspaceIndexTimeoutMs(undefined, 90_000.9), 90_000)
        assert.strictEqual(resolveWorkspaceIndexTimeoutMs(0, 90_000), 90_000)
        assert.strictEqual(resolveWorkspaceIndexTimeoutMs(undefined, -1), DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS)
        assert.strictEqual(resolveWorkspaceIndexTimeoutMs(undefined, Number.NaN), DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS)

        mockConnection.workspace.getConfiguration.resolves({ workspaceIndexTimeoutMs: 240_000.7 })
        const loaded = await cfg.getConfiguration()
        assert.strictEqual(loaded.workspaceIndexTimeoutMs, 240_000)

        mockConnection.workspace.getConfiguration.resolves({ workspaceIndexTimeoutMs: 0 })
        const handler = mockConnection.onDidChangeConfiguration.firstCall.args[0]
        await handler({ settings: {} })
        const reset = await cfg.getConfiguration()
        assert.strictEqual(reset.workspaceIndexTimeoutMs, DEFAULT_WORKSPACE_INDEX_TIMEOUT_MS)
    })

    it('reuses unchanged closed files during indexFiles and reparses on content or limit changes', async () => {
        const root = await createTempWorkspace()
        const filePath = path.join(root, 'stable.m')
        const initialSource = 'function stable()\nend\n'
        const updatedSource = 'function stable()\nx = 1;\nend\n'
        await fs.writeFile(filePath, initialSource, 'utf8')
        const fileUri = URI.file(filePath).toString()
        const file = { fsPath: filePath, canonicalKey: canonicalFileKey(filePath), uri: fileUri }

        const parsedBatches: string[][] = []
        mockMvm.feval.callsFake(async (_fn: string, _nargout: number, args: any[]) => {
            const filePaths: string[] = args[0].mwdata
            parsedBatches.push([...filePaths])
            const results = await Promise.all(filePaths.map(async fp => {
                const raw = await fs.readFile(fp, 'utf8')
                return {
                    filePath: fp,
                    status: 'ok',
                    codeData: createRawCodeInfo(path.basename(fp, '.m')),
                    normalizedSource: raw,
                    rawByteSha256: computeRawByteSha256(raw)
                }
            }))
            return { result: [makeMdaCell(results)] }
        })

        const first = await indexer.indexFiles([file])
        assert.strictEqual(first.status, 'complete')
        assert.strictEqual(parsedBatches.length, 1)

        const second = await indexer.indexFiles([file])
        assert.strictEqual(second.status, 'complete')
        assert.deepStrictEqual(second.indexedFiles, [fileUri])
        assert.strictEqual(parsedBatches.length, 1, 'Unchanged closed file with matching SHA-256 should not be reparsed')

        await fs.writeFile(filePath, updatedSource, 'utf8')
        const third = await indexer.indexFiles([file])
        assert.strictEqual(third.status, 'complete')
        assert.strictEqual(parsedBatches.length, 2, 'Modified disk bytes must trigger a reparse')

        currentSettings.maxFileSizeForAnalysis = 10
        const fourth = await indexer.indexFiles([file])
        assert.strictEqual(fourth.status, 'complete')
        assert.strictEqual(parsedBatches.length, 3, 'Lowered maxFileSizeForAnalysis must bypass reuse and re-evaluate')
    })

    it('preserves Created(NewCase.m) when followed by Deleted(oldcase.m) in the same watched-file batch', async () => {
        const root = await createTempWorkspace()
        const oldPath = path.join(root, 'caseTarget.m')
        const newPath = path.join(root, 'CaseTarget.m')
        await fs.writeFile(oldPath, 'function caseTarget()\nend\n', 'utf8')
        const oldUri = URI.file(oldPath).toString()
        const newUri = URI.file(newPath).toString()
        workspaceFolders = [{ uri: URI.file(root).toString(), name: 'root' }]

        mockMvm.feval.callsFake(async (fn: string, _nargout: number, args: any[]) => {
            if (fn === 'matlabls.handlers.indexing.parseInfoFromFiles') {
                return {
                    result: [makeMdaCell(args[0].mwdata.map((fp: string) => ({
                        filePath: fp,
                        status: 'ok',
                        codeData: createRawCodeInfo(path.basename(fp, '.m')),
                        normalizedSource: `function ${path.basename(fp, '.m')}()\nend\n`,
                        rawByteSha256: computeRawByteSha256(`function ${path.basename(fp, '.m')}()\nend\n`)
                    })))]
                }
            }
            return { result: [createRawCodeInfo('CaseTarget')] }
        })

        assert.strictEqual((await workspaceIndexer.ensureWorkspaceIndexed()).state, 'complete')
        await fs.rename(oldPath, newPath)
        await fs.writeFile(newPath, 'function CaseTarget()\nend\n', 'utf8')

        // Created(NewCase) arrives BEFORE Deleted(oldCase) in the same batch
        await workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [
                { uri: newUri, type: FileChangeType.Created },
                { uri: oldUri, type: FileChangeType.Deleted }
            ]
        })

        const afterState = await workspaceIndexer.ensureWorkspaceIndexed()
        assert.strictEqual(afterState.eligibleFileKeys.has(canonicalFileKey(newUri)), true)
        assert.strictEqual(fileInfoIndex.hasCodeInfo(newUri), true)
    })
})
