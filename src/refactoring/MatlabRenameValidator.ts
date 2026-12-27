// Copyright 2026 The MathWorks, Inc.

import type { RenameValidationInput, RenameValidationOutcome } from './RenameValidation'
import { validateLocalRename } from './LocalRename'
import { validateRenameDestinations } from './RenameDestinations'
import { validateClassReferences } from './ClassRename'
import { validateWorkspaceReferences } from './WorkspaceRename'

const MATLAB_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]*$/

/**
 * MATLAB context-sensitive block/declaration keywords that can parse ambiguously
 * inside classdef bodies, functions, or methods.
 */
export const MATLAB_CONTEXT_SENSITIVE_KEYWORDS: ReadonlySet<string> = new Set([
    'arguments',
    'events',
    'methods',
    'properties',
    'enumeration'
])

const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function validateName ({ oldName, newName, plannedRenames, envInfo }: RenameValidationInput): RenameValidationOutcome {
    if (newName === oldName) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'same_name',
            reason: `New name "${newName}" is identical to the current symbol name.`
        }
    }

    if (!MATLAB_IDENTIFIER_RE.test(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'invalid_identifier',
            reason: `"${newName}" is not a valid MATLAB identifier (must match ^[A-Za-z][A-Za-z0-9_]*$).`
        }
    }

    if (newName.length > envInfo.namelengthmax) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'name_too_long',
            reason: `"${newName}" exceeds MATLAB namelengthmax (${newName.length} > ${envInfo.namelengthmax}).`
        }
    }

    if (envInfo.keywords.has(newName)) {
        const releaseLabel = envInfo.matlabRelease.length > 0 ? envInfo.matlabRelease : 'the active MATLAB release'
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'reserved_keyword',
            reason: `"${newName}" is a reserved MATLAB keyword in ${releaseLabel}.`
        }
    }

    if (MATLAB_CONTEXT_SENSITIVE_KEYWORDS.has(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'context_keyword',
            reason: `"${newName}" is a context-sensitive MATLAB declaration keyword and is rejected to prevent ambiguous parsing.`
        }
    }

    if (process.platform === 'win32' && plannedRenames.length > 0 && WINDOWS_RESERVED_DEVICE_NAME_RE.test(newName)) {
        return {
            ok: false,
            status: 'rejected',
            reasonCode: 'invalid_identifier',
            reason: `"${newName}" is a reserved Windows device filename and cannot be used as a file or class folder name.`
        }
    }

    return { ok: true }
}

/** Check destinations before caller precedence. Preserve path evidence for plan sealing. */
export async function validateMatlabRename (input: RenameValidationInput): Promise<RenameValidationOutcome> {
    const name = validateName(input)
    if (!name.ok) return name

    const { target } = input
    if (target.kind === 'local_file') return validateLocalRename({ ...input, target })

    const destination = await validateRenameDestinations(input)
    if (!destination.ok) return destination

    let references: RenameValidationOutcome
    switch (target.kind) {
        case 'local_class':
        case 'private_static_method':
            references = await validateClassReferences({ ...input, target })
            break
        case 'public_function':
        case 'class':
        case 'static_method':
            references = await validateWorkspaceReferences({ ...input, target })
            break
        default:
            return {
                ok: false,
                status: 'unsupported',
                reason: `Target kind "${target.kind}" is not supported for cross-file rename.`
            }
    }
    return references.ok ? destination : references
}
