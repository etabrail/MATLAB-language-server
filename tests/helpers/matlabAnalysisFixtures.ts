// Copyright 2026 The MathWorks, Inc.

import assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { MATLAB_ANALYSIS_PROTOCOL_VERSION } from '../../src/lifecycle/MatlabAnalysisProtocol'

interface ClosedSource {
    rawBytesBase64: string
    rawByteSha256: string
}

interface Script {
    relativePath: string
    source: string
    sha256: string
}

interface HelperCall {
    expectedHelperRange: [number, number, number, number]
}

interface MatlabFixtures {
    'matlab-source-revision': {
        vectors: {
            bom_crlf: ClosedSource
            bare_cr: ClosedSource
            non_bmp: ClosedSource
            open_bom_crlf: { text: string, textUtf8Sha256: string }
        }
    }
    'matlab-navigation': {
        fixtures: {
            outgoing_scripts: {
                variants: Record<string, Script & { expectedStatus: string, expectedTargetKind: string, expectedEdgeKind: string }>
                callers: { bare_name: Script }
            }
            outgoing_sites: {
                helper: Script
                nonBmpCaller: Script & HelperCall
                bomCrlfScript: ClosedSource & HelperCall & { relativePath: string }
                protoClassdef: Script
                protoBody: Script
            }
            outgoing_races: {
                callerBefore: Script & { selectorName: string }
                callerAfter: Script
                helperV1: Script
            }
        }
    }
}

export function loadMatlabFixture<K extends keyof MatlabFixtures> (name: K): MatlabFixtures[K] {
    const file = path.resolve(__dirname, '../fixtures', `${name}.json`)
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as MatlabFixtures[K] & { protocolVersion: number }
    assert.strictEqual(data.protocolVersion, MATLAB_ANALYSIS_PROTOCOL_VERSION, `Unexpected protocolVersion in ${file}`)
    return data
}
