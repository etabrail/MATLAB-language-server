// Copyright 2026 The MathWorks, Inc.

import { ClientCapabilities, ErrorCodes, ResponseError } from 'vscode-languageserver/node'

export const MATLAB_ANALYSIS_PROTOCOL_KEY = 'matlabAnalysisProtocol' as const
export const MATLAB_ANALYSIS_PROTOCOL_VERSION = 56 as const

export interface MatlabAnalysisProtocolCapability {
    readonly version: typeof MATLAB_ANALYSIS_PROTOCOL_VERSION
}

export type ReferenceFormat = 'sites' | 'runs' | 'rows'

interface MatlabAnalysisCapabilities {
    readonly [MATLAB_ANALYSIS_PROTOCOL_KEY]: MatlabAnalysisProtocolCapability
    readonly matlabReferenceRuns?: true
    readonly matlabReferenceEntityRows?: true
}

export class MatlabAnalysisProtocolSession {
    private accepted: MatlabAnalysisCapabilities | null = null

    get referenceFormat (): ReferenceFormat {
        if (this.accepted?.matlabReferenceEntityRows === true) return 'rows'
        return this.accepted?.matlabReferenceRuns === true ? 'runs' : 'sites'
    }

    negotiateFromInitialize (capabilities: ClientCapabilities | undefined): MatlabAnalysisCapabilities | null {
        this.accepted = null

        const experimental: unknown = capabilities?.experimental
        if (typeof experimental !== 'object' || experimental === null || Array.isArray(experimental)) {
            return null
        }

        if (!Object.prototype.hasOwnProperty.call(experimental, MATLAB_ANALYSIS_PROTOCOL_KEY)) {
            return null
        }

        const raw = (experimental as Record<string, unknown>)[MATLAB_ANALYSIS_PROTOCOL_KEY]
        if (!isExactProtocolVersion(raw)) {
            throw new ResponseError(
                ErrorCodes.InvalidParams,
                `Unsupported or malformed experimental.${MATLAB_ANALYSIS_PROTOCOL_KEY}; expected {"version": ${MATLAB_ANALYSIS_PROTOCOL_VERSION}}.`,
                { retry: false }
            )
        }

        const runs = (experimental as Record<string, unknown>).matlabReferenceRuns === true
        const rows = runs && (experimental as Record<string, unknown>).matlabReferenceEntityRows === true
        this.accepted = {
            [MATLAB_ANALYSIS_PROTOCOL_KEY]: { version: MATLAB_ANALYSIS_PROTOCOL_VERSION },
            ...(runs ? { matlabReferenceRuns: true } : {}),
            ...(rows ? { matlabReferenceEntityRows: true } : {})
        }
        return this.accepted
    }

    requireAccepted (method: string): void {
        if (this.accepted == null) {
            throw new ResponseError(
                ErrorCodes.InvalidRequest,
                `Custom request "${method}" requires an accepted experimental.${MATLAB_ANALYSIS_PROTOCOL_KEY} v${MATLAB_ANALYSIS_PROTOCOL_VERSION} session.`
            )
        }
    }

    reset (): void {
        this.accepted = null
    }
}

function isExactProtocolVersion (value: unknown): value is MatlabAnalysisProtocolCapability {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    return keys.length === 1 &&
        keys[0] === 'version' &&
        typeof record.version === 'number' &&
        Number.isInteger(record.version) &&
        record.version === MATLAB_ANALYSIS_PROTOCOL_VERSION
}
