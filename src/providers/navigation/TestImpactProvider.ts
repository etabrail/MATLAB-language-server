// Copyright 2026 The MathWorks, Inc.

import { TextDocuments } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { BoundAnalysisOptions, NavigationSessionDependencies } from '../../indexing/MatlabNavigationSession'
import { resolveMatlabTestImpact } from '../../indexing/TestImpactEngine'
import { parseTestImpactParams, TestImpactResult } from './MatlabNavigationProtocol'

export default class TestImpactProvider {
    constructor (private readonly deps: NavigationSessionDependencies) {}

    async handleResolveTestImpactRequest (
        rawParams: unknown,
        documentManager: TextDocuments<TextDocument>,
        options?: BoundAnalysisOptions
    ): Promise<TestImpactResult> {
        const params = parseTestImpactParams(rawParams)
        return await resolveMatlabTestImpact(params, this.deps, documentManager, options)
    }
}
