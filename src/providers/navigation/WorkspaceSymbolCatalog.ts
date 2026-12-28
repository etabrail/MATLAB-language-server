// Copyright 2026 The MathWorks, Inc.

import FileInfoIndex from '../../indexing/FileInfoIndex'
import MatlabSymbolCatalog, { BuildMatlabSymbolCatalogInput } from '../../indexing/MatlabSymbolCatalog'

export type WorkspaceCatalogFiles = Omit<BuildMatlabSymbolCatalogInput, 'fileInfoIndex' | 'trackedView'>

interface CatalogSnapshot {
    readonly revision: number
    readonly keys: readonly string[]
    readonly failed: readonly string[]
    readonly skipped: readonly string[]
    readonly catalog: MatlabSymbolCatalog
}

function sameFiles (a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((uri, i) => uri === b[i])
}

/** Keep one full catalog per provider. Eligibility and diagnostics can change independently of the index. */
export default class WorkspaceSymbolCatalog {
    private snapshot?: CatalogSnapshot

    constructor (private readonly fileInfoIndex: FileInfoIndex) {}

    get (files: WorkspaceCatalogFiles): MatlabSymbolCatalog {
        const revision = this.fileInfoIndex.getContentRevision()
        const last = this.snapshot
        if (last != null &&
            last.keys.length === files.eligibleKeys.size &&
            sameFiles(last.failed, files.failedFiles) && sameFiles(last.skipped, files.skippedFiles) &&
            last.keys.every(key => files.eligibleKeys.has(key))) {
            if (last.revision === revision) return last.catalog

            const key = this.fileInfoIndex.getSingleChangedFileSince(last.revision)
            if (key != null && files.eligibleKeys.has(key)) {
                const catalog = last.catalog.withUpdatedFile(this.fileInfoIndex, key)
                if (catalog != null) {
                    this.snapshot = { ...last, revision, catalog }
                    return catalog
                }
            }
        }

        const catalog = MatlabSymbolCatalog.build({ ...files, fileInfoIndex: this.fileInfoIndex })
        this.snapshot = {
            revision,
            keys: Array.from(files.eligibleKeys),
            failed: [...files.failedFiles],
            skipped: [...files.skippedFiles],
            catalog
        }
        return catalog
    }
}
