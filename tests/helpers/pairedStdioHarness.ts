// Copyright 2026 The MathWorks, Inc.

/** Test-only entry point shared by Serena's paired stdio harness launchers. */

import { startFieldAnalysisStdioHarness } from './fieldAnalysisStdioHarness'
import { startNavigationStdioHarness } from './navigationStdioHarness'
import { startQuerySymbolsStdioHarness } from './querySymbolsStdioHarness'

export interface PairedStdioHarnessOptions {
    readonly harness: 'field' | 'navigation' | 'symbols'
    readonly fixturePath: string
    readonly statsPath: string
}

export function startPairedStdioHarness (options: PairedStdioHarnessOptions): void {
    const harnessOptions = { fixturePath: options.fixturePath, statsPath: options.statsPath }
    switch (options.harness) {
        case 'field':
            startFieldAnalysisStdioHarness(harnessOptions)
            break
        case 'navigation':
            startNavigationStdioHarness(harnessOptions)
            break
        case 'symbols':
            startQuerySymbolsStdioHarness(harnessOptions)
            break
    }
}
