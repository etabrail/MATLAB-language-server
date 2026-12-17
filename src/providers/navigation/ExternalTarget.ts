// Copyright 2026 The MathWorks, Inc.

import {
    canonicalFileKey,
    isFileUri,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../../utils/CanonicalUriUtils'

export type ExternalFileTargetKind =
    | 'class'
    | 'function'
    | 'method'
    | 'property'
    | 'event'
    | 'script'
    | 'unknown'

export type ExternalMetadataTargetKind =
    | 'class'
    | 'method'
    | 'property'

export type ExternalBuiltinTargetKind = 'builtin'

export type ExternalTargetKind = ExternalFileTargetKind | ExternalBuiltinTargetKind

export interface FileExternalTarget {
    readonly origin: 'file'
    readonly qualifiedName: string
    readonly kind: ExternalFileTargetKind
    readonly uri: string
}

export interface MetadataExternalTarget {
    readonly origin: 'metadata'
    readonly qualifiedName: string
    readonly kind: ExternalMetadataTargetKind
}

export interface BuiltinExternalTarget {
    readonly origin: 'builtin'
    readonly qualifiedName: string
    readonly kind: ExternalBuiltinTargetKind
}

export type ExternalTarget =
    | FileExternalTarget
    | MetadataExternalTarget
    | BuiltinExternalTarget

function requireNonBlankQualifiedName (qualifiedName: string): string {
    if (typeof qualifiedName !== 'string' || qualifiedName.trim().length === 0) {
        throw new Error('ExternalTarget qualifiedName must be a non-blank string.')
    }
    return qualifiedName
}

const FILE_URI_EMPTY_PATH_AUTHORITY_REGEX = /^file:\/\/[^/]+$/i

export function createFileExternalTarget (
    qualifiedName: string,
    kind: ExternalFileTargetKind,
    uri: string
): FileExternalTarget {
    const validName = requireNonBlankQualifiedName(qualifiedName)
    if (
        typeof uri !== 'string' ||
        uri.trim().length === 0 ||
        uri.includes('?') ||
        uri.includes('#') ||
        (isFileUri(uri) && !uri.toLowerCase().startsWith('file://')) ||
        FILE_URI_EMPTY_PATH_AUTHORITY_REGEX.test(uri)
    ) {
        throw new Error(`FileExternalTarget requires a canonical file:// URI; got "${uri}".`)
    }
    const canonicalUri = toCanonicalFileUri(uri)
    if (
        !isFileUri(canonicalUri) ||
        !canonicalUri.startsWith('file://') ||
        canonicalUri.includes('?') ||
        canonicalUri.includes('#') ||
        tryGetNormalizedFsPath(canonicalUri) == null
    ) {
        throw new Error(`FileExternalTarget requires a canonical file:// URI; got "${uri}".`)
    }
    return {
        origin: 'file',
        qualifiedName: validName,
        kind,
        uri: canonicalUri
    }
}

export function createMetadataExternalTarget (
    qualifiedName: string,
    kind: ExternalMetadataTargetKind
): MetadataExternalTarget {
    return {
        origin: 'metadata',
        qualifiedName: requireNonBlankQualifiedName(qualifiedName),
        kind
    }
}

export function createBuiltinExternalTarget (
    qualifiedName: string
): BuiltinExternalTarget {
    return {
        origin: 'builtin',
        qualifiedName: requireNonBlankQualifiedName(qualifiedName),
        kind: 'builtin'
    }
}

export function externalTargetKey (target: ExternalTarget): string {
    return JSON.stringify([
        target.origin,
        target.qualifiedName,
        target.kind,
        target.origin === 'file' ? canonicalFileKey(target.uri) : null
    ])
}

export function getExternalTargetFsPath (target: ExternalTarget): string | undefined {
    if (target.origin !== 'file') {
        return undefined
    }
    return tryGetNormalizedFsPath(target.uri) ?? undefined
}
