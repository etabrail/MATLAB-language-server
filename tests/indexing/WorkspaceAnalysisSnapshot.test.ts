// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import * as os from 'os'
import * as path from 'path'
import sinon from 'sinon'
import { FileChangeType, TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { URI } from 'vscode-uri'
import FileInfoIndex, { CodeInfo, FileIndexEntry } from '../../src/indexing/FileInfoIndex'
import WorkspaceIndexer from '../../src/indexing/WorkspaceIndexer'
import Indexer, { computeRawByteSha256 } from '../../src/indexing/Indexer'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import { MVM } from '../../src/mvm/impl/MVM'
import PathSynchronizer from '../../src/lifecycle/PathSynchronizer'
import PathResolver from '../../src/providers/navigation/PathResolver'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyWorkspaceEntry,
    computeScannedFileSetDigest,
    isWorkspaceAnalysisSnapshotUnchanged
} from '../../src/indexing/WorkspaceAnalysisSnapshot'
import { canonicalFileKey, toCanonicalFileUri } from '../../src/utils/CanonicalUriUtils'

function makeEmptyCodeInfo (): CodeInfo {
    return {
        package: '',
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes: []
        }
    }
}

describe('WorkspaceAnalysisSnapshot (Wave 3.1 Hardening)', () => {
    afterEach(() => {
        sinon.restore()
    })

    it('classifies the selected open entry by version, size status, and usable code', () => {
        const current = {
            lifecycleState: 'open',
            indexedOpenVersion: 7,
            status: 'ok',
            codeInfo: makeEmptyCodeInfo()
        } as FileIndexEntry
        assert.strictEqual(classifyWorkspaceEntry(current, 7), 'usable')
        assert.strictEqual(classifyWorkspaceEntry(current, 8), 'failed')
        assert.strictEqual(classifyWorkspaceEntry({ ...current, status: 'skippedSizeLimit' } as FileIndexEntry, 7), 'size-skipped')
        assert.strictEqual(classifyWorkspaceEntry({ ...current, status: 'error' } as FileIndexEntry, 7), 'failed')
        assert.strictEqual(classifyWorkspaceEntry(undefined, 7), 'failed')
    })

    it('detects closed-file generation invalidation synchronously while shouldIndexWorkspace() is paused before workspaceEpoch advances', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const closedUri = toCanonicalFileUri('file:///repo/closedCaller.m')
        const closedSrc = 'function closedCaller()\nend\n'
        const tok = fileInfoIndex.beginDiskIndex(closedUri)
        assert.ok(tok != null)
        fileInfoIndex.commitCodeInfo(
            closedUri,
            makeEmptyCodeInfo(),
            tok,
            closedSrc,
            computeRawByteSha256(Buffer.from(closedSrc, 'utf8'))
        )

        const fakeIndexer = {
            indexFileFromDisk: sinon.stub().resolves({ status: 'ok' })
        } as unknown as Indexer
        const workspaceIndexer = new WorkspaceIndexer(fakeIndexer, fileInfoIndex)

        // Pause shouldIndexWorkspace() deterministically via a deferred promise inside ConfigurationManager.getConfiguration
        let releaseConfig!: (settings: Settings) => void
        const configGate = new Promise<Settings>(resolve => {
            releaseConfig = resolve
        })
        sinon.stub(ConfigurationManager, 'getConfiguration').returns(configGate)

        const openDocs: TextDocument[] = []
        const documentManager = {
            all: () => openDocs,
            get: () => undefined
        } as unknown as TextDocuments<TextDocument>

        const pathSynchronizer = {
            getPathEpoch: () => 1
        } as unknown as PathSynchronizer
        let resolverCacheEpoch = 1
        const pathResolver = {
            getCacheEpoch: () => resolverCacheEpoch
        } as unknown as PathResolver

        const deps = {
            workspaceIndexer,
            pathSynchronizer,
            pathResolver,
            fileInfoIndex,
            documentManager
        }

        const beforeEpoch = workspaceIndexer.getState().epoch
        const beforeMutationEpoch = workspaceIndexer.getMutationEpoch()
        const snapshot = captureWorkspaceAnalysisSnapshot(deps)

        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps), true)
        // Read-only snapshot omits content hashing
        assert.strictEqual(snapshot.closedFileHashes, undefined)
        assert.strictEqual(snapshot.scannedFileSetDigest, undefined)

        // Fire a watched Changed event — Phase A runs synchronously, then blocks inside shouldIndexWorkspace()!
        const mutationPromise = workspaceIndexer.handleDidChangeWatchedFiles({
            changes: [{ uri: closedUri, type: FileChangeType.Changed }]
        })

        // workspaceEpoch has NOT advanced yet because applyWatchedFilesMutation is paused at shouldIndexWorkspace()
        assert.strictEqual(workspaceIndexer.getState().epoch, beforeEpoch)
        // mutationEpoch AND closed file generation BOTH advanced synchronously!
        assert.strictEqual(workspaceIndexer.getMutationEpoch(), beforeMutationEpoch + 1)
        assert.notStrictEqual(fileInfoIndex.getEntry(closedUri)?.generation, tok.generation)
        // Snapshot immediately invalidates without waiting for async indexing!
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps), false)

        // Release paused gate cleanly
        releaseConfig({
            installPath: '',
            matlabConnectionTiming: ConnectionTiming.OnStart,
            indexWorkspace: false,
            telemetry: false,
            maxFileSizeForAnalysis: 0,
            signIn: false,
            defaultEditor: false,
            ignoredPaths: [],
            ignoredPathsBaseUri: ''
        })
        await mutationPromise

        // Also verify PathResolver.cacheEpoch invalidation alone invalidates a fresh snapshot
        const snap2 = captureWorkspaceAnalysisSnapshot(deps)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snap2, deps), true)
        resolverCacheEpoch += 1
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snap2, deps), false)
    })

    it('invalidates read snapshots on deletion, folder clear, same-version reopen, and open edits', () => {
        const fileInfoIndex = new FileInfoIndex()
        const workspaceIndexer = new WorkspaceIndexer({} as Indexer, fileInfoIndex)
        const uri = toCanonicalFileUri('file:///repo/item.m')
        const source = 'function item()\nend\n'
        const hash = computeRawByteSha256(Buffer.from(source, 'utf8'))
        let docs: TextDocument[] = []
        const deps = {
            workspaceIndexer,
            pathSynchronizer: { getPathEpoch: () => 1 } as unknown as PathSynchronizer,
            pathResolver: { getCacheEpoch: () => 1 } as unknown as PathResolver,
            fileInfoIndex,
            documentManager: { all: () => docs, get: () => undefined } as unknown as TextDocuments<TextDocument>
        }
        const commitClosed = (): void => {
            const token = fileInfoIndex.beginDiskIndex(uri)
            assert.ok(token != null)
            fileInfoIndex.commitCodeInfo(uri, makeEmptyCodeInfo(), token, source, hash)
        }

        commitClosed()
        const beforeDelete = captureWorkspaceAnalysisSnapshot(deps)
        assert.strictEqual(fileInfoIndex.deleteFile(uri), true)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(beforeDelete, deps), false)

        commitClosed()
        const beforeClear = captureWorkspaceAnalysisSnapshot(deps)
        assert.deepStrictEqual(fileInfoIndex.clearFolder('file:///repo'), [canonicalFileKey(uri)])
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(beforeClear, deps), false)

        commitClosed()
        const beforeReopen = captureWorkspaceAnalysisSnapshot(deps)
        const openToken = fileInfoIndex.markDocumentOpen(uri, 1)
        docs = [TextDocument.create(uri, 'matlab', 1, source)]
        fileInfoIndex.commitCodeInfo(uri, makeEmptyCodeInfo(), openToken, source, hash)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(beforeReopen, deps), false)

        const beforeOpenEdit = captureWorkspaceAnalysisSnapshot(deps)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(beforeOpenEdit, deps), true)
        fileInfoIndex.markDocumentChanged(uri, 2)
        docs = [TextDocument.create(uri, 'matlab', 2, `${source}\n`)]
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(beforeOpenEdit, deps), false)
    })

    it('captures raw-byte SHA-256 hashes and deterministic scannedFileSetDigest only when includeContentHashes=true', () => {
        const fileInfoIndex = new FileInfoIndex()
        const uriA = toCanonicalFileUri('file:///repo/a.m')
        const uriB = toCanonicalFileUri('file:///repo/b.m')
        const srcA = 'function a()\r\nend\r\n'
        const srcB = 'function b()\nend\n'
        const hashA = computeRawByteSha256(Buffer.from(srcA, 'utf8'))
        const hashB = computeRawByteSha256(Buffer.from(srcB, 'utf8'))

        const tokA = fileInfoIndex.beginDiskIndex(uriA)
        assert.ok(tokA != null)
        fileInfoIndex.commitCodeInfo(uriA, makeEmptyCodeInfo(), tokA, 'function a()\nend\n', hashA)

        const docB = TextDocument.create(uriB, 'matlab', 2, srcB)
        const tokB = fileInfoIndex.markDocumentOpen(uriB, 2)
        fileInfoIndex.commitCodeInfo(uriB, makeEmptyCodeInfo(), tokB, srcB, hashB)

        const deps = {
            workspaceIndexer: {
                getStatus: () => ({
                    state: 'complete' as const,
                    epoch: 3,
                    mutationEpoch: 5
                }),
                getMutationEpoch: () => 5
            },
            pathSynchronizer: { getPathEpoch: () => 2 },
            pathResolver: { getCacheEpoch: () => 7 },
            fileInfoIndex,
            documentManager: {
                all: () => [docB],
                get: (u: string) => u === uriB ? docB : undefined
            } as unknown as TextDocuments<TextDocument>
        }

        const snapWithHashes = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes: true })
        assert.strictEqual(snapWithHashes.closedFileHashes?.get(canonicalFileKey(uriA)), hashA)
        assert.strictEqual(snapWithHashes.openFiles.get(canonicalFileKey(uriB))?.rawByteSha256, hashB)
        assert.strictEqual(snapWithHashes.openFiles.get(canonicalFileKey(uriB))?.version, 2)
        assert.ok(typeof snapWithHashes.scannedFileSetDigest === 'string' && snapWithHashes.scannedFileSetDigest.length === 64)

        // Changing open document version invalidates the snapshot immediately
        const docBv3 = TextDocument.create(uriB, 'matlab', 3, srcB)
        deps.documentManager = {
            all: () => [docBv3],
            get: (u: string) => u === uriB ? docBv3 : undefined
        } as unknown as TextDocuments<TextDocument>
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapWithHashes, deps), false)
    })

    it('stores exact raw-byte SHA-256 on FileIndexEntry via Indexer.indexFileFromDisk (preserving BOM+CRLF bytes) and clears it on invalidation', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-sha256-'))
        try {
            const filePath = path.join(tmpDir, 'bomCrlf.m')
            const rawBytes = Buffer.concat([
                Buffer.from([0xef, 0xbb, 0xbf]),
                Buffer.from('function y = bomCrlf()\r\n    y = 1;\r\nend\r\n', 'utf8')
            ])
            await fs.writeFile(filePath, rawBytes)
            const expectedSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex')

            const fileInfoIndex = new FileInfoIndex()
            const fakeMvm = {
                isReady: () => true,
                feval: sinon.stub().resolves({ result: [makeEmptyCodeInfo()] })
            } as unknown as MVM
            const fakeLifecycle = {} as unknown as MatlabLifecycleManager

            sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
                installPath: '',
                matlabConnectionTiming: ConnectionTiming.OnStart,
                indexWorkspace: true,
                telemetry: false,
                maxFileSizeForAnalysis: 0,
                signIn: false,
                defaultEditor: false,
                ignoredPaths: [],
                ignoredPathsBaseUri: ''
            })

            const indexer = new Indexer(fakeLifecycle, fakeMvm, fileInfoIndex)
            const fileUri = toCanonicalFileUri(URI.file(filePath).toString())
            const res = await indexer.indexFileFromDisk(fileUri)
            assert.strictEqual(res.status, 'ok')

            const entry = fileInfoIndex.getEntry(fileUri)
            assert.ok(entry != null)
            assert.strictEqual(entry.rawByteSha256, expectedSha256)
            // Normalized source stripped BOM and CRLF, while rawByteSha256 hashes original raw disk bytes
            assert.strictEqual(entry.normalizedSourceText, 'function y = bomCrlf()\n    y = 1;\nend\n')
            assert.notStrictEqual(
                entry.rawByteSha256,
                crypto.createHash('sha256').update(entry.normalizedSourceText ?? '', 'utf8').digest('hex')
            )

            // Invalidating for disk mutation must clear the stale rawByteSha256 immediately
            fileInfoIndex.invalidateForDiskMutation(fileUri)
            assert.strictEqual(fileInfoIndex.getEntry(fileUri)?.rawByteSha256, undefined)
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('detects token-checked commits, aggregate rebuilds, and paused standalone @Class sibling indexing without watched-file invalidation', async () => {
        const fileInfoIndex = new FileInfoIndex()
        const clsFolderUri = toCanonicalFileUri('file:///repo/@MyCls')
        const clsUri = toCanonicalFileUri('file:///repo/@MyCls/MyCls.m')
        const helperUri = toCanonicalFileUri('file:///repo/@MyCls/helper.m')

        const makeClsCodeInfo = (): CodeInfo => ({
            package: '',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: true,
            classDefFolder: clsFolderUri,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [],
                classScope: {
                    declarationNameId: { name: 'MyCls', range: [0, 9, 0, 14] },
                    range: [0, 0, 2, 3],
                    isPublic: true,
                    baseClasses: [],
                    propertiesBlocks: [],
                    enumerationsBlocks: [],
                    methodsBlocks: [],
                    eventsBlocks: [],
                    properties: [],
                    enumerations: [],
                    nestedScopes: []
                }
            }
        })
        const makeHelperCodeInfo = (): CodeInfo => ({
            package: '',
            sections: [],
            classReferences: [],
            conditionalBlocks: [],
            hasClassInfo: true,
            classDefFolder: clsFolderUri,
            globalScope: {
                variableDefinitions: [],
                variableReferences: [],
                functionOrUnboundReferences: [],
                globals: [],
                functionScopes: [{
                    declarationNameId: { name: 'helper', range: [0, 9, 0, 15] },
                    range: [0, 0, 1, 3],
                    isPublic: true,
                    isPrototype: false,
                    isConstructor: false,
                    isStaticMethod: false,
                    variableDefinitions: [],
                    variableReferences: [],
                    functionOrUnboundReferences: [],
                    globals: [],
                    nestedScopes: [],
                    inputArgs: [],
                    outputArgs: [],
                    argumentsBlocks: []
                }]
            }
        })

        const clsTok = fileInfoIndex.beginDiskIndex(clsUri)!
        fileInfoIndex.commitCodeInfo(clsUri, makeClsCodeInfo(), clsTok, 'classdef MyCls\nend\n', computeRawByteSha256('classdef MyCls\nend\n'))
        const helperTok = fileInfoIndex.beginDiskIndex(helperUri)!
        fileInfoIndex.commitCodeInfo(helperUri, makeHelperCodeInfo(), helperTok, 'function helper()\nend\n', computeRawByteSha256('function helper()\nend\n'))

        let releaseSibling!: () => void
        const fakeIndexer = {
            indexFolders: sinon.stub().callsFake(() => new Promise(resolve => {
                releaseSibling = () => resolve({
                    status: 'complete',
                    indexedFiles: [clsUri, helperUri],
                    failedFiles: [],
                    skippedFiles: [],
                    discoveredFileKeys: new Set([canonicalFileKey(clsUri), canonicalFileKey(helperUri)]),
                    discoveryErrors: []
                })
            }))
        } as unknown as Indexer
        const workspaceIndexer = new WorkspaceIndexer(fakeIndexer, fileInfoIndex)

        const deps = {
            workspaceIndexer,
            pathSynchronizer: { getPathEpoch: () => 1 } as unknown as PathSynchronizer,
            pathResolver: { getCacheEpoch: () => 1 } as unknown as PathResolver,
            fileInfoIndex,
            documentManager: { all: () => [], get: () => undefined } as unknown as TextDocuments<TextDocument>
        }

        // 1. Direct token-checked commit on an existing entry (same generation!) MUST invalidate snapshot via indexContentRevision
        const snapBeforeCommit = captureWorkspaceAnalysisSnapshot(deps)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapBeforeCommit, deps), true)
        const unchangedGenToken = fileInfoIndex.beginDiskIndex(helperUri)!
        assert.strictEqual(unchangedGenToken.generation, helperTok.generation)
        fileInfoIndex.commitCodeInfo(helperUri, makeHelperCodeInfo(), unchangedGenToken, 'function helper()\n% edited\nend\n', computeRawByteSha256('function helper()\n% edited\nend\n'))
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.generation, helperTok.generation)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapBeforeCommit, deps), false)

        // 2. Starting standalone @Class sibling indexing MUST synchronously invalidate snapshot even while paused before workspaceEpoch advances
        const snapBeforeSibling = captureWorkspaceAnalysisSnapshot(deps)
        const beforeWsEpoch = workspaceIndexer.getState().epoch
        const siblingPromise = workspaceIndexer.indexClassFolderSiblings(clsFolderUri)
        assert.strictEqual(workspaceIndexer.getState().epoch, beforeWsEpoch)
        assert.strictEqual(isWorkspaceAnalysisSnapshotUnchanged(snapBeforeSibling, deps), false)
        releaseSibling()
        await siblingPromise

        // 3. Failing or deleting @Class/Class.m MUST clear surviving helper's stale rawByteSha256
        assert.ok(fileInfoIndex.getEntry(helperUri)?.rawByteSha256 != null)
        fileInfoIndex.markFileFailed(clsUri, 'Syntax error')
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.status, 'error')
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.codeInfo, undefined)
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.rawByteSha256, undefined)

        // Re-commit valid classdef + helper, then lose classScope on classdef reparse -> also clears helper's rawByteSha256
        fileInfoIndex.commitCodeInfo(clsUri, makeClsCodeInfo(), undefined, 'classdef MyCls\nend\n', computeRawByteSha256('classdef MyCls\nend\n'))
        fileInfoIndex.commitCodeInfo(helperUri, makeHelperCodeInfo(), undefined, 'function helper()\nend\n', computeRawByteSha256('function helper()\nend\n'))
        assert.ok(fileInfoIndex.getEntry(helperUri)?.rawByteSha256 != null)
        fileInfoIndex.commitCodeInfo(clsUri, makeEmptyCodeInfo(), undefined, 'x = 1;\n', computeRawByteSha256('x = 1;\n'))
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.status, 'error')
        assert.strictEqual(fileInfoIndex.getEntry(helperUri)?.rawByteSha256, undefined)
    })

    it('produces locale-independent, order-independent, unambiguously framed scannedFileSetDigest across Unicode and delimiter paths', () => {
        const emptyOpen = new Map<string, { generation: number, version: number, rawByteSha256?: string }>()

        // 1. Reversed insertion order + distinct NFC/NFD Unicode keys produce identical digests regardless of order
        const nfcKey = 'file:///repo/caf\u00e9.m'
        const nfdKey = 'file:///repo/cafe\u0301.m'
        const h1 = computeRawByteSha256('one')
        const h2 = computeRawByteSha256('two')
        const closedHashes = new Map<string, string | undefined>([
            [nfcKey, h1],
            [nfdKey, h2]
        ])
        const dForward = computeScannedFileSetDigest([nfcKey, nfdKey], emptyOpen, closedHashes)
        const dReverse = computeScannedFileSetDigest([nfdKey, nfcKey], emptyOpen, closedHashes)
        assert.strictEqual(dForward, dReverse)

        // 2. Delimiter/newline injection cannot collide a single crafted key with two separate keys
        const craftedKey = `a|closed|${h1}\nb`
        const dCrafted = computeScannedFileSetDigest(
            [craftedKey],
            emptyOpen,
            new Map([[craftedKey, h2]])
        )
        const dTwoKeys = computeScannedFileSetDigest(
            ['a', 'b'],
            emptyOpen,
            new Map([['a', h1], ['b', h2]])
        )
        assert.notStrictEqual(dCrafted, dTwoKeys)
    })

    it('requires valid 64-char lowercase hex rawByteSha256 on Indexer.indexFiles batch ok results', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mls-batch-sha-'))
        try {
            const files = ['good.m', 'missingHash.m', 'emptyHash.m', 'badHash.m', 'upperHash.m'].map(name => {
                const fsPath = path.join(tmpDir, name)
                const uri = toCanonicalFileUri(URI.file(fsPath).toString())
                return { name, fsPath, uri, canonicalKey: canonicalFileKey(uri) }
            })
            for (const f of files) {
                await fs.writeFile(f.fsPath, `function ${path.basename(f.name, '.m')}()\nend\n`, 'utf8')
            }

            const validHash = computeRawByteSha256('function good()\nend\n')
            const fileInfoIndex = new FileInfoIndex()
            const fakeMvm = {
                isReady: () => true,
                feval: sinon.stub().resolves({
                    result: [{
                        mwtype: 'cell',
                        mwsize: [1, files.length],
                        mwdata: [
                            { filePath: files[0].fsPath, status: 'ok', codeData: makeEmptyCodeInfo(), normalizedSource: 'function good()\nend\n', rawByteSha256: validHash },
                            { filePath: files[1].fsPath, status: 'ok', codeData: makeEmptyCodeInfo(), normalizedSource: 'function missingHash()\nend\n' },
                            { filePath: files[2].fsPath, status: 'ok', codeData: makeEmptyCodeInfo(), normalizedSource: 'function emptyHash()\nend\n', rawByteSha256: '' },
                            { filePath: files[3].fsPath, status: 'ok', codeData: makeEmptyCodeInfo(), normalizedSource: 'function badHash()\nend\n', rawByteSha256: 'not-a-valid-sha256' },
                            { filePath: files[4].fsPath, status: 'ok', codeData: makeEmptyCodeInfo(), normalizedSource: 'function upperHash()\nend\n', rawByteSha256: validHash.toUpperCase() }
                        ]
                    }]
                })
            } as unknown as MVM

            sinon.stub(ConfigurationManager, 'getConfiguration').resolves({
                installPath: '',
                matlabConnectionTiming: ConnectionTiming.OnStart,
                indexWorkspace: true,
                telemetry: false,
                maxFileSizeForAnalysis: 0,
                signIn: false,
                defaultEditor: false,
                ignoredPaths: [],
                ignoredPathsBaseUri: ''
            })

            const indexer = new Indexer({} as unknown as MatlabLifecycleManager, fakeMvm, fileInfoIndex)
            const batchRes = await indexer.indexFiles(files)

            assert.strictEqual(batchRes.status, 'partial')
            assert.deepStrictEqual(batchRes.indexedFiles, [files[0].uri])
            assert.strictEqual(batchRes.failedFiles.length, 4)
            assert.strictEqual(fileInfoIndex.getEntry(files[0].uri)?.rawByteSha256, validHash)
            for (const badFile of files.slice(1)) {
                assert.strictEqual(fileInfoIndex.getEntry(badFile.uri)?.status, 'error')
                assert.strictEqual(fileInfoIndex.getEntry(badFile.uri)?.rawByteSha256, undefined)
            }
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true })
        }
    })

    it('excludes closed entries outside scannedFileKeys from closedFileHashes when scannedFileKeys is provided', () => {
        const fileInfoIndex = new FileInfoIndex()
        const eligibleUri = toCanonicalFileUri('file:///repo/eligible.m')
        const nonEligibleUri = toCanonicalFileUri('file:///repo/notebook.mlx')
        const eligibleSrc = 'function eligible()\nend\n'
        const eligibleHash = computeRawByteSha256(Buffer.from(eligibleSrc, 'utf8'))

        const tok = fileInfoIndex.beginDiskIndex(eligibleUri)
        assert.ok(tok != null)
        fileInfoIndex.commitCodeInfo(eligibleUri, makeEmptyCodeInfo(), tok, eligibleSrc, eligibleHash)
        fileInfoIndex.markFileFailed(nonEligibleUri, 'Unable to parse binary .mlx file')
        assert.strictEqual(fileInfoIndex.getEntry(nonEligibleUri)?.rawByteSha256, undefined)

        const deps = {
            workspaceIndexer: {
                getStatus: () => ({ state: 'complete' as const, epoch: 1, mutationEpoch: 1 }),
                getMutationEpoch: () => 1
            },
            pathSynchronizer: { getPathEpoch: () => 1 },
            pathResolver: { getCacheEpoch: () => 1 },
            fileInfoIndex,
            documentManager: { all: () => [], get: () => undefined } as unknown as TextDocuments<TextDocument>
        }

        const eligibleKey = canonicalFileKey(eligibleUri)
        const nonEligibleKey = canonicalFileKey(nonEligibleUri)
        const scopedSnap = captureWorkspaceAnalysisSnapshot(deps, {
            includeContentHashes: true,
            scannedFileKeys: new Set([eligibleKey])
        })
        assert.strictEqual(scopedSnap.closedFileHashes?.get(eligibleKey), eligibleHash)
        assert.strictEqual(scopedSnap.closedFileHashes?.has(nonEligibleKey), false)

        const unscopedSnap = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes: true })
        assert.strictEqual(unscopedSnap.closedFileHashes?.get(eligibleKey), eligibleHash)
        assert.strictEqual(unscopedSnap.closedFileHashes?.has(nonEligibleKey), true)
    })
})
