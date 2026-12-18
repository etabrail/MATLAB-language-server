// Copyright 2026 The MathWorks, Inc.

import * as crypto from 'crypto'
import sinon from 'sinon'
import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import DocumentIndexer from '../../src/indexing/DocumentIndexer'
import MatlabNavigationSession, { NavigationSessionDependencies } from '../../src/indexing/MatlabNavigationSession'
import { BoundPositionTarget } from '../../src/providers/navigation/MatlabNavigationProtocol'
import FileInfoIndex, { CodeInfo } from '../../src/indexing/FileInfoIndex'
import { WorkspaceIndexState } from '../../src/indexing/WorkspaceIndexer'
import ConfigurationManager, { ConnectionTiming, Settings } from '../../src/lifecycle/ConfigurationManager'
import { MatlabConnection } from '../../src/lifecycle/MatlabCommunicationManager'
import MatlabLifecycleManager from '../../src/lifecycle/MatlabLifecycleManager'
import NotificationService from '../../src/notifications/NotificationService'
import PathResolver, { PathResolutionResult } from '../../src/providers/navigation/PathResolver'
import FieldPathProvider, {
    FieldPathPathSynchronizer,
    FieldPathProviderDependencies,
    FieldPathReleaseEnvironmentProvider,
    FieldPathWorkspaceIndexer
} from '../../src/providers/navigation/FieldPathProvider'
import { RenameEnvironmentInfo } from '../../src/refactoring/MatlabRenameEnvironmentService'
import { canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath } from '../../src/utils/CanonicalUriUtils'

type RawFunctionInfo = CodeInfo['globalScope']['functionScopes'][number]

export interface Deferred<T> {
    readonly promise: Promise<T>
    readonly resolve: (value: T | PromiseLike<T>) => void
    readonly reject: (reason?: unknown) => void
}

export function createDeferred<T> (): Deferred<T> {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

export function computeSourceDigest (source: string): string {
    return crypto.createHash('sha256').update(Buffer.from(source, 'utf8')).digest('hex')
}

export function makeResolvedPathResult (uri: string): PathResolutionResult {
    const canonicalUri = toCanonicalFileUri(uri)
    const fsPath = tryGetNormalizedFsPath(canonicalUri)
    if (fsPath == null) {
        throw new Error(`Expected filesystem path for URI: ${canonicalUri}`)
    }
    return {
        status: 'resolved',
        uri: canonicalUri,
        canonicalKey: canonicalFileKey(canonicalUri),
        fsPath
    }
}

export function makeFieldAnalysisSettings (overrides: Partial<Settings> = {}): Settings {
    return {
        installPath: '',
        matlabConnectionTiming: ConnectionTiming.OnStart,
        indexWorkspace: true,
        ignoredPaths: [],
        telemetry: false,
        maxFileSizeForAnalysis: 0,
        signIn: false,
        prewarmGraphics: false,
        defaultEditor: false,
        ...overrides
    }
}

export function buildFunctionCodeInfo (source: string, pkg = ''): CodeInfo {
    const lines = source.split('\n')
    const fnStarts: Array<{
        line: number
        name: string
        nameCol: number
        inputs: string[]
        outputs: string[]
    }> = []

    for (let li = 0; li < lines.length; li++) {
        const m = /^\s*function\s+(?:(?:\[([^\]]*)\]|([A-Za-z]\w*))\s*=\s*)?([A-Za-z]\w*)(?:\s*\(([^)]*)\))?/.exec(lines[li])
        if (m != null) {
            const name = m[3]
            const fnKeywordEnd = lines[li].indexOf('function') + 8
            const eqIdx = lines[li].indexOf('=', fnKeywordEnd)
            const searchFrom = eqIdx >= 0 ? eqIdx + 1 : fnKeywordEnd
            const nameCol = lines[li].indexOf(name, searchFrom)
            const outRaw = m[1] ?? m[2] ?? ''
            const outputs = outRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            const inRaw = m[4] ?? ''
            const inputs = inRaw.split(/[\s,]+/).filter(x => /^[A-Za-z]\w*$/.test(x))
            fnStarts.push({ line: li, name, nameCol, inputs, outputs })
        }
    }

    const functionScopes: RawFunctionInfo[] = []
    for (let i = 0; i < fnStarts.length; i++) {
        const cur = fnStarts[i]
        const endLine = i + 1 < fnStarts.length ? fnStarts[i + 1].line - 1 : lines.length - 1
        const varDefs: RawFunctionInfo['variableDefinitions'] = []
        const unboundRefs: RawFunctionInfo['functionOrUnboundReferences'] = []

        for (let li = cur.line + 1; li <= endLine; li++) {
            const assignMatch = /^\s*([A-Za-z]\w*)\s*=(?!=)/.exec(lines[li])
            if (assignMatch != null) {
                const vName = assignMatch[1]
                const col = lines[li].indexOf(vName)
                varDefs.push({
                    name: vName,
                    range: [li, col, li, col + vName.length],
                    components: [{ name: vName, range: [li, col, li, col + vName.length] }]
                })
            }
            for (const builtin of ['eval', 'evalc', 'evalin', 'assignin', 'run', 'import']) {
                const re = new RegExp(`\\b${builtin}\\b`, 'g')
                let bm = re.exec(lines[li])
                while (bm != null) {
                    unboundRefs.push({
                        name: builtin,
                        range: [li, bm.index, li, bm.index + builtin.length],
                        components: [{ name: builtin, range: [li, bm.index, li, bm.index + builtin.length] }]
                    })
                    bm = re.exec(lines[li])
                }
            }
        }

        functionScopes.push({
            declarationNameId: {
                name: cur.name,
                range: [cur.line, cur.nameCol, cur.line, cur.nameCol + cur.name.length]
            },
            range: [cur.line, 0, endLine, lines[endLine].length],
            isPublic: true,
            isPrototype: false,
            isConstructor: false,
            isStaticMethod: false,
            variableDefinitions: varDefs,
            variableReferences: [],
            functionOrUnboundReferences: unboundRefs,
            globals: [],
            nestedScopes: [],
            inputArgs: cur.inputs,
            outputArgs: cur.outputs,
            argumentsBlocks: []
        })
    }

    return {
        package: pkg,
        sections: [],
        classReferences: [],
        conditionalBlocks: [],
        hasClassInfo: false,
        globalScope: {
            variableDefinitions: [],
            variableReferences: [],
            functionOrUnboundReferences: [],
            globals: [],
            functionScopes
        }
    }
}

export function makeDefaultRenameEnvironmentInfo (): RenameEnvironmentInfo {
    return {
        namelengthmax: 63,
        keywords: new Set(['if', 'end', 'function']),
        matlabRelease: 'R2026b',
        isR2019bOrLater: true,
        isR2026aOrLater: true
    }
}

export interface AddFixtureFileOptions {
    readonly includeInEligible?: boolean
    readonly openVersion?: number
    readonly openInEditor?: boolean
}

export interface FieldAnalysisHarnessOptions {
    readonly matlabAvailable?: boolean
    readonly indexWorkspace?: boolean
    readonly wsState?: Partial<WorkspaceIndexState>
    readonly workspaceRoots?: readonly string[]
    readonly envInfo?: RenameEnvironmentInfo | null
    readonly isUriEligibleForWorkspace?: (uri: string) => boolean
    readonly onEnsureAllOpenDocumentsIndexed?: (attemptCall: number, docs: readonly TextDocument[]) => void | Promise<void>
    readonly onEnsureWorkspaceIndexed?: (attemptCall: number, state: WorkspaceIndexState) => WorkspaceIndexState | Promise<WorkspaceIndexState>
    readonly onEnsurePathReady?: (attemptCall: number, currentPathEpoch: number) => number | void | Promise<number | void>
    readonly onGetPathEpoch?: (currentPathEpoch: number) => number
    readonly onGetWorkspaceFolderUris?: (callCount: number, currentRoots: readonly string[]) => string[]
    readonly onResolvePathDetailed?: (
        name: string,
        contextUri: string,
        callerPackage: string
    ) => PathResolutionResult | Promise<PathResolutionResult>
}

export interface FieldAnalysisProviderHarness {
    readonly provider: FieldPathProvider
    readonly documentManager: TextDocuments<TextDocument>
    readonly fileInfoIndex: FileInfoIndex
    readonly openDocs: Map<string, TextDocument>
    readonly eligibleFileKeys: Set<string>
    readonly ensureAllOpenStub: sinon.SinonStub
    readonly ensureWorkspaceIndexedStub: sinon.SinonStub
    readonly ensurePathReadyStub: sinon.SinonStub
    readonly resolvePathDetailedStub: sinon.SinonStub
    readonly target: (uri: string, line: number, character: number) => BoundPositionTarget
    readonly addFile: (fsPath: string, src: string, opts?: AddFixtureFileOptions) => string
    readonly updateOpenDocument: (uri: string, src: string, version: number, opts?: { commitIndex?: boolean }) => void
    readonly commitOpenDocument: (uri: string, src: string, version: number) => void
    readonly commitClosedFile: (uri: string, src: string) => void
    readonly setEligible: (uri: string, eligible: boolean) => void
    readonly setWorkspaceRoots: (roots: readonly string[]) => void
    readonly setWorkspaceState: (patch: Partial<WorkspaceIndexState>) => void
    readonly setWorkspaceEpoch: (epoch: number) => void
    readonly bumpWorkspaceEpoch: () => number
    readonly setPathEpoch: (epoch: number) => void
    readonly bumpPathEpoch: () => number
    readonly getWorkspaceFolderCallCount: () => number
    readonly getPathEpochCallCount: () => number
    readonly setOnEnsureAllOpenDocumentsIndexed: (
        handler: ((attemptCall: number, docs: readonly TextDocument[]) => void | Promise<void>) | undefined
    ) => void
    readonly setOnEnsureWorkspaceIndexed: (
        handler: ((attemptCall: number, state: WorkspaceIndexState) => WorkspaceIndexState | Promise<WorkspaceIndexState>) | undefined
    ) => void
    readonly setOnEnsurePathReady: (
        handler: ((attemptCall: number, currentPathEpoch: number) => number | void | Promise<number | void>) | undefined
    ) => void
    readonly setOnGetPathEpoch: (handler: ((currentPathEpoch: number) => number) | undefined) => void
    readonly setOnGetWorkspaceFolderUris: (
        handler: ((callCount: number, currentRoots: readonly string[]) => string[]) | undefined
    ) => void
    readonly setOnResolvePathDetailed: (
        handler: ((name: string, contextUri: string, callerPackage: string) => PathResolutionResult | Promise<PathResolutionResult>) | undefined
    ) => void
}

export function createTestFieldProvider (
    deps: Omit<FieldPathProviderDependencies, 'navigation'>,
    documentIndexer: Pick<DocumentIndexer, 'ensureAllOpenDocumentsIndexed'>
): FieldPathProvider {
    const navigation = new MatlabNavigationSession({
        ...deps,
        indexer: {},
        documentIndexer: { ...documentIndexer, ensureDocumentParsed: async () => true }
    } as unknown as NavigationSessionDependencies)
    return new FieldPathProvider({ ...deps, navigation })
}

export function createFieldAnalysisProviderHarness (
    options: FieldAnalysisHarnessOptions = {}
): FieldAnalysisProviderHarness {
    const fileInfoIndex = new FileInfoIndex()
    const matlabLifecycleManager = new MatlabLifecycleManager()
    sinon.stub(NotificationService, 'sendNotification')
    sinon.stub(matlabLifecycleManager, 'getMatlabConnection').resolves(
        options.matlabAvailable === false ? null : ({} as MatlabConnection)
    )
    sinon.stub(ConfigurationManager, 'getConfiguration').resolves(
        makeFieldAnalysisSettings({ indexWorkspace: options.indexWorkspace ?? true })
    )

    const openDocs = new Map<string, TextDocument>()
    const documentManager = new TextDocuments(TextDocument)
    sinon.stub(documentManager, 'get').callsFake((uri: string) => openDocs.get(canonicalFileKey(uri)))
    sinon.stub(documentManager, 'all').callsFake(() => Array.from(openDocs.values()))

    const eligibleFileKeys = new Set<string>(options.wsState?.eligibleFileKeys ?? [])
    let wsStateConfig: Partial<WorkspaceIndexState> = { ...options.wsState }
    let wsEpoch = options.wsState?.epoch ?? 1
    let mutationEpoch = options.wsState?.mutationEpoch ?? 1
    let workspaceRoots: string[] = (options.workspaceRoots ?? ['/repo']).map(r => toCanonicalFileUri(r))
    let pathEpochVal = 1
    let workspaceFolderCallCount = 0
    let pathEpochCallCount = 0

    let onEnsureAllOpen = options.onEnsureAllOpenDocumentsIndexed
    let onEnsureWorkspaceIndexed = options.onEnsureWorkspaceIndexed
    let onEnsurePathReady = options.onEnsurePathReady
    let onGetPathEpoch = options.onGetPathEpoch
    let onGetWorkspaceFolderUris = options.onGetWorkspaceFolderUris
    let onResolvePathDetailed = options.onResolvePathDetailed

    const getState = (): WorkspaceIndexState => ({
        state: wsStateConfig.state ?? 'complete',
        epoch: wsEpoch,
        mutationEpoch,
        eligibleFileKeys,
        failedFiles: wsStateConfig.failedFiles ?? [],
        skippedFiles: wsStateConfig.skippedFiles ?? [],
        error: wsStateConfig.error
    })

    let ensureWorkspaceCalls = 0
    const ensureWorkspaceIndexedStub = sinon.stub().callsFake(async () => {
        ensureWorkspaceCalls += 1
        const state = getState()
        if (onEnsureWorkspaceIndexed != null) {
            return await onEnsureWorkspaceIndexed(ensureWorkspaceCalls, state)
        }
        return state
    })

    const workspaceIndexer: FieldPathWorkspaceIndexer = {
        getState,
        getStatus: getState,
        getMutationEpoch: () => mutationEpoch,
        getWorkspaceFolderUris: () => {
            workspaceFolderCallCount += 1
            if (onGetWorkspaceFolderUris != null) {
                return onGetWorkspaceFolderUris(workspaceFolderCallCount, workspaceRoots)
            }
            return [...workspaceRoots]
        },
        isUriEligibleForWorkspace: (uri: string) => options.isUriEligibleForWorkspace?.(uri) ?? true,
        ensureWorkspaceIndexed: ensureWorkspaceIndexedStub
    }

    let flushCalls = 0
    const ensureAllOpenStub = sinon.stub().callsFake(async (docs: readonly TextDocument[]) => {
        flushCalls += 1
        if (onEnsureAllOpen != null) {
            await onEnsureAllOpen(flushCalls, docs)
        }
        return true
    })
    const documentIndexer = {
        ensureAllOpenDocumentsIndexed: ensureAllOpenStub
    }

    let pathReadyCalls = 0
    const ensurePathReadyStub = sinon.stub().callsFake(async () => {
        pathReadyCalls += 1
        if (onEnsurePathReady != null) {
            const override = await onEnsurePathReady(pathReadyCalls, pathEpochVal)
            if (typeof override === 'number') {
                return override
            }
        }
        return pathEpochVal
    })
    const pathSynchronizer: FieldPathPathSynchronizer = {
        ensurePathReady: ensurePathReadyStub,
        getPathEpoch: () => {
            pathEpochCallCount += 1
            if (onGetPathEpoch != null) {
                return onGetPathEpoch(pathEpochVal)
            }
            return pathEpochVal
        }
    }

    const resolvePathDetailedStub = sinon.stub().callsFake(
        async (name: string, contextUri: string, callerPackage: string): Promise<PathResolutionResult> => {
            if (onResolvePathDetailed != null) {
                return await onResolvePathDetailed(name, contextUri, callerPackage)
            }
            return { status: 'not_found' }
        }
    )
    const pathResolver = {
        getCacheEpoch: () => 1,
        resolvePathDetailed: resolvePathDetailedStub
    } as unknown as PathResolver

    const renameEnvProvider: FieldPathReleaseEnvironmentProvider = {
        getEnvironmentInfo: async () => options.envInfo !== undefined
            ? options.envInfo
            : makeDefaultRenameEnvironmentInfo()
    }

    const provider = createTestFieldProvider({
        matlabLifecycleManager,
        fileInfoIndex,
        pathResolver,
        workspaceIndexer,
        pathSynchronizer,
        renameEnvProvider
    }, documentIndexer)

    const addFile = (fsPath: string, src: string, opts?: AddFixtureFileOptions): string => {
        const uri = toCanonicalFileUri(fsPath)
        const key = canonicalFileKey(uri)
        const ci = buildFunctionCodeInfo(src)
        const digest = computeSourceDigest(src)
        const openInEditor = opts?.openInEditor !== false
        const version = opts?.openVersion ?? 1

        if (openInEditor) {
            const token = fileInfoIndex.markDocumentOpen(uri, version)
            fileInfoIndex.commitCodeInfo(uri, ci, token, src, digest)
            openDocs.set(key, TextDocument.create(uri, 'matlab', version, src))
        } else {
            const token = fileInfoIndex.invalidateForDiskMutation(uri)
            if (token == null) {
                throw new Error(`Could not acquire closed write token for ${uri}`)
            }
            fileInfoIndex.commitCodeInfo(uri, ci, token, src, digest)
        }

        if (opts?.includeInEligible !== false) {
            eligibleFileKeys.add(key)
        }
        return uri
    }

    const updateOpenDocument = (
        uri: string,
        src: string,
        version: number,
        opts?: { commitIndex?: boolean }
    ): void => {
        const canonicalUri = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonicalUri)
        const token = fileInfoIndex.markDocumentChanged(canonicalUri, version)
        openDocs.set(key, TextDocument.create(canonicalUri, 'matlab', version, src))
        if (opts?.commitIndex !== false) {
            const ci = buildFunctionCodeInfo(src)
            fileInfoIndex.commitCodeInfo(canonicalUri, ci, token, src, computeSourceDigest(src))
        }
    }

    const commitOpenDocument = (uri: string, src: string, version: number): void => {
        const canonicalUri = toCanonicalFileUri(uri)
        const token = fileInfoIndex.markDocumentChanged(canonicalUri, version)
        const ci = buildFunctionCodeInfo(src)
        fileInfoIndex.commitCodeInfo(canonicalUri, ci, token, src, computeSourceDigest(src))
    }

    const commitClosedFile = (uri: string, src: string): void => {
        const canonicalUri = toCanonicalFileUri(uri)
        const token = fileInfoIndex.invalidateForDiskMutation(canonicalUri)
        if (token == null) {
            throw new Error(`Cannot commit closed file while open: ${canonicalUri}`)
        }
        const ci = buildFunctionCodeInfo(src)
        fileInfoIndex.commitCodeInfo(canonicalUri, ci, token, src, computeSourceDigest(src))
    }

    return {
        provider,
        documentManager,
        fileInfoIndex,
        openDocs,
        eligibleFileKeys,
        ensureAllOpenStub,
        ensureWorkspaceIndexedStub,
        ensurePathReadyStub,
        resolvePathDetailedStub,
        target: (uri, line, character) => {
            const doc = documentManager.get(uri)
            if (doc == null) throw new Error('Expected an open test document')
            return {
                kind: 'position',
                source: {
                    uri,
                    lifecycleState: 'open',
                    openVersion: doc.version,
                    textUtf8Sha256: computeSourceDigest(doc.getText())
                },
                position: { line, character }
            }
        },
        addFile,
        updateOpenDocument,
        commitOpenDocument,
        commitClosedFile,
        setEligible: (uri: string, eligible: boolean) => {
            const key = canonicalFileKey(toCanonicalFileUri(uri))
            if (eligible) {
                eligibleFileKeys.add(key)
            } else {
                eligibleFileKeys.delete(key)
            }
        },
        setWorkspaceRoots: (roots: readonly string[]) => {
            workspaceRoots = roots.map(r => toCanonicalFileUri(r))
        },
        setWorkspaceState: (patch: Partial<WorkspaceIndexState>) => {
            wsStateConfig = { ...wsStateConfig, ...patch }
            if (patch.epoch != null) {
                wsEpoch = patch.epoch
            }
            if (patch.mutationEpoch != null) {
                mutationEpoch = patch.mutationEpoch
            }
        },
        setWorkspaceEpoch: (epoch: number) => {
            wsEpoch = epoch
        },
        bumpWorkspaceEpoch: () => {
            wsEpoch += 1
            return wsEpoch
        },
        setPathEpoch: (epoch: number) => {
            pathEpochVal = epoch
        },
        bumpPathEpoch: () => {
            pathEpochVal += 1
            return pathEpochVal
        },
        getWorkspaceFolderCallCount: () => workspaceFolderCallCount,
        getPathEpochCallCount: () => pathEpochCallCount,
        setOnEnsureAllOpenDocumentsIndexed: (handler) => {
            onEnsureAllOpen = handler
        },
        setOnEnsureWorkspaceIndexed: (handler) => {
            onEnsureWorkspaceIndexed = handler
        },
        setOnEnsurePathReady: (handler) => {
            onEnsurePathReady = handler
        },
        setOnGetPathEpoch: (handler) => {
            onGetPathEpoch = handler
        },
        setOnGetWorkspaceFolderUris: (handler) => {
            onGetWorkspaceFolderUris = handler
        },
        setOnResolvePathDetailed: (handler) => {
            onResolvePathDetailed = handler
        }
    }
}
