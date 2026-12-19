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

interface FieldAnalysisCase {
    id: string
    source: string
    helper?: { name: string, source: string }
    visibility: 'builtin' | 'direct' | 'admitted' | 'hidden' | 'skipped'
    usagePosition: [number, number]
    shapePosition: [number, number]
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
    'matlab-field-analysis': {
        cases: FieldAnalysisCase[]
    }
    'matlab-navigation': {
        fixtures: {
            outgoing_scripts: {
                variants: Record<string, Script & { expectedTargetKind: string, expectedEdgeKind: string }>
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
            recursive_and_imports: {
                pkgTarget: Script & {
                    package: string
                    declarationRange: [number, number, number, number]
                    selectionRange: [number, number, number, number]
                    recursiveCallRange: [number, number, number, number]
                }
                usesPkg: Script & {
                    importRange: [number, number, number, number]
                    callRange: [number, number, number, number]
                }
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
