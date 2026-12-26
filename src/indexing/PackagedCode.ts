// Copyright 2026 The MathWorks, Inc.

import { TextDocument } from 'vscode-languageserver-textdocument'
import ConfigurationManager from '../lifecycle/ConfigurationManager'
import MatlabLifecycleManager from '../lifecycle/MatlabLifecycleManager'
import Logger from '../logging/Logger'
import parse from '../mvm/MdaParser'
import MVM from '../mvm/impl/MVM'
import { canonicalFileKey, prepareCanonicalFolderKey, toCanonicalFileUri } from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import WorkspaceIgnoreMatcher from '../utils/WorkspaceIgnoreMatcher'
import FileInfoIndex, { FileIndexEntry, MatlabCodeInfo, TrackedFileInfoView } from './FileInfoIndex'
import Indexer, { discoverCodeFiles, DiscoveredFile } from './Indexer'
import PhysicalFileAnalysis from './PhysicalFileAnalysis'

interface RawPackagedCode {
    readonly filePath: string
    readonly code?: string
    readonly errorInfo?: string
}

/** Overlays packaged code on the workspace files, so that one scan can read both. */
class PackagedCodeView implements TrackedFileInfoView {
    private readonly analyses = new WeakMap<Readonly<FileIndexEntry>, PhysicalFileAnalysis>()

    constructor (
        private readonly packaged: FileInfoIndex,
        private readonly workspace: FileInfoIndex,
        private readonly tracked?: TrackedFileInfoView
    ) {}

    getEntry (uri: string): Readonly<FileIndexEntry> | undefined {
        return this.getEntryByCanonicalKey(canonicalFileKey(uri))
    }

    getEntryByCanonicalKey (canonicalKey: string): Readonly<FileIndexEntry> | undefined {
        return this.packaged.getEntryByCanonicalKey(canonicalKey) ??
            (this.tracked ?? this.workspace).getEntryByCanonicalKey(canonicalKey)
    }

    getCodeInfo (uri: string): MatlabCodeInfo | undefined {
        const entry = this.getEntry(uri)
        return entry?.status === 'ok' ? entry.codeInfo : undefined
    }

    getPhysicalFile (uri: string): PhysicalFileAnalysis | undefined {
        if (this.tracked != null && this.packaged.getEntry(uri) == null) {
            return this.tracked.getPhysicalFile(uri)
        }
        const entry = this.getEntry(uri)
        if (entry?.status !== 'ok' || entry.codeInfo == null || entry.normalizedSourceText == null) {
            return undefined
        }
        let analysis = this.analyses.get(entry)
        if (analysis == null) {
            analysis = new PhysicalFileAnalysis(entry.codeInfo, entry.normalizedSourceText)
            this.analyses.set(entry, analysis)
        }
        return analysis
    }

    recordClassFolderDependency (classDefFolderUri: string): void {
        this.tracked?.recordClassFolderDependency(classDefFolderUri)
    }

    getClassFolderEntries (classDefFolderUri: string): ReadonlyArray<Readonly<FileIndexEntry>> {
        return this.tracked?.getClassFolderEntries(classDefFolderUri) ??
            [...this.workspace.getEntriesWithinFolder(prepareCanonicalFolderKey(toCanonicalFileUri(classDefFolderUri)))]
    }
}

/**
 * Code of the apps and live scripts which mention an identifier.
 * Positions refer to the code, not to the package which contains it.
 */
export class PackagedCodeMentions {
    constructor (
        private readonly index: FileInfoIndex,
        readonly fileKeys: ReadonlySet<string>,
        readonly failedFiles: readonly string[],
        readonly skippedFiles: readonly string[]
    ) {}

    /** Creates a view of the workspace which also contains the packaged code. */
    createView (workspace: FileInfoIndex, tracked?: TrackedFileInfoView): TrackedFileInfoView {
        return new PackagedCodeView(this.index, workspace, tracked)
    }
}

/** Finds uses of identifiers in App Designer apps and live scripts, which the workspace index leaves out. */
export default class PackagedCodeReader {
    constructor (
        private readonly matlabLifecycleManager: MatlabLifecycleManager,
        private readonly mvm: MVM
    ) {}

    /**
     * Reads the current files from disk, except for those which the workspace ignores.
     * The workspace index reports folders which cannot be searched.
     */
    async findMentions (folderUris: readonly string[], name: string): Promise<PackagedCodeMentions> {
        const { ignoredPaths, ignoredPathsBaseUri } = await ConfigurationManager.getConfiguration()
        const ignoreMatcher = new WorkspaceIgnoreMatcher({ ignoredPaths, ignoredPathsBaseUri, workspaceFolderUris: [...folderUris] })
        const { files, linkedFiles } = await discoverCodeFiles(folderUris, ignoreMatcher, FileNameUtils.isPackagedCodeFile)

        const index = new FileInfoIndex()
        const indexer = new Indexer(this.matlabLifecycleManager, this.mvm, index)
        const fileKeys = new Set<string>()
        const failedFiles = [...linkedFiles]
        const skippedFiles: string[] = []
        const rawByKey = await this.readCode(files, name)
        for (const file of files) {
            const raw = rawByKey.get(file.canonicalKey)
            if (raw == null || raw.errorInfo != null) {
                failedFiles.push(file.uri)
                continue
            }
            if (raw.code == null) continue

            // parse the code only if it mentions the name
            const { status } = await indexer.indexDocumentWithResult(TextDocument.create(file.uri, 'matlab', 0, raw.code))
            if (status === 'ok') {
                fileKeys.add(file.canonicalKey)
            } else {
                (status === 'skippedSizeLimit' ? skippedFiles : failedFiles).push(file.uri)
            }
        }
        return new PackagedCodeMentions(index, fileKeys, failedFiles, skippedFiles)
    }

    private async readCode (files: readonly DiscoveredFile[], name: string): Promise<ReadonlyMap<string, RawPackagedCode>> {
        const rawByKey = new Map<string, RawPackagedCode>()
        if (files.length === 0) return rawByKey
        try {
            const response = await this.mvm.feval('matlabls.handlers.indexing.readPackagedCode', 1, [
                { mwtype: 'string', mwsize: [1, files.length], mwdata: files.map(file => file.fsPath) },
                name
            ])
            if (response == null || 'error' in response) {
                throw new Error(String(response?.error?.msg ?? 'No response from MATLAB.'))
            }
            const parsed: RawPackagedCode | RawPackagedCode[] = parse(response.result?.[0])
            for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
                rawByKey.set(canonicalFileKey(raw.filePath), raw)
            }
        } catch (error) {
            Logger.error(`Could not read the code of apps and live scripts: ${String(error)}`)
        }
        return rawByKey
    }
}
