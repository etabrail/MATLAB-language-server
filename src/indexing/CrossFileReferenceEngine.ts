// Copyright 2026 The MathWorks, Inc.

import * as fs from 'fs/promises'
import * as path from 'path'
import {
    ErrorCodes,
    Location,
    LSPErrorCodes,
    Position,
    Range,
    ResponseError,
    TextDocuments
} from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import FileInfoIndex, {
    FileIndexEntry,
    FunctionParentScope,
    Identifier,
    MatlabClassdefInfo,
    MatlabClassInfo,
    MatlabCodeInfo,
    MatlabFunctionInfo,
    MatlabFunctionScopeInfo,
    MatlabGlobalScopeInfo,
    NamedRange,
    ScopedNamedRange,
    TrackedFileInfoView
} from './FileInfoIndex'
import DocumentIndexer from './DocumentIndexer'
import {
    compareKeyedReferences,
    KeyedReference,
    keyReference,
    RecordedReferenceOccurrence,
    ReferenceOccurrenceCollector,
    ReferenceOccurrences,
    referenceLocationKey
} from './ReferenceOccurrences'
import WorkspaceIndexer, { WorkspaceIndexDiagnosticState, WorkspaceIndexState, WorkspaceIndexStatusView } from './WorkspaceIndexer'
import Indexer from './Indexer'
import type PackagedCodeReader from './PackagedCode'
import PathSynchronizer from '../lifecycle/PathSynchronizer'
import ConfigurationManager, { resolveWorkspaceIndexTimeoutMs, Settings } from '../lifecycle/ConfigurationManager'
import PathResolver from '../providers/navigation/PathResolver'
import MatlabRunResolver, { BARE_SCRIPT_NAME_RE } from './MatlabRunResolver'
import { resolveExpressionFileOnly } from './ExpressionFileResolver'
import {
    canonicalFileKey,
    dirnameNormalizedPath,
    hasPrivateFolderSegment,
    isInPrivateFolder,
    prepareCanonicalFolderKey,
    toCanonicalFileUri,
    tryGetNormalizedFsPath
} from '../utils/CanonicalUriUtils'
import * as FileNameUtils from '../utils/FileNameUtils'
import { isPositionWithinRange } from '../utils/PositionUtils'
import {
    ActiveImportsSnapshot,
    classifyMethodAttributes,
    classifyMethodStrictlyPrivateStatus,
    classifyPropertyAttributes,
    collectOwnedScopes,
    EMPTY_SCOPE_IMPORT_TABLE,
    findAnonymousLambdaParamAtPosition,
    findEnclosingScopeContext,
    findOpenDocumentByUri,
    functionScopeHasShadowingDeclaration,
    getBlockCommentMarkerOnLine,
    getDirectPresumedClassInstanceName,
    getScopeUri,
    hasSingleExplicitParameter,
    isExplicitFirstParameter,
    isTransposeQuote,
    parsePersistentDeclarations,
    recoverClassRefMember,
    recoverDottedChainAt,
    skipDoubleQuotedString,
    skipSingleQuotedCharVector,
    ScopeImportTable,
    ScopedVisitContext,
    skipBlockCommentFromLineStart,
    skipHorizontalWhitespaceAndContinuations,
    SourceIndex,
    splitClassRefComponents
} from './MatlabSourceRecovery'
import {
    captureWorkspaceAnalysisSnapshot,
    classifyClassFolderRelation,
    classifyWorkspaceEntry,
    collectEligibleWorkspaceKeys,
    ClassFolderRelation,
    isWorkspaceAnalysisSnapshotUnchanged,
    WorkspaceAnalysisSnapshot
} from './WorkspaceAnalysisSnapshot'
import {
    buildClassHierarchyIndex,
    ClassHierarchyIndex,
    ExternalClassMetadataProvider,
    getWorkspaceMethodAttributes
} from './ClassHierarchyIndex'
import {
    analyzeFileDynamicDispatch,
    analyzeFileMetaClassReferences,
    collectFolderSymbolInventory,
    FileDynamicDispatchAnalysis,
    isPrimitiveTypeProvablyIncompatible,
    isWorkspaceClassKeyProvablyIncompatible,
    parseTypedProperties,
    privateDirectoryVisits,
    scopedPathAddition,
    testClassPathRoot,
    isTestPathRestore,
    capturedDirectCall,
    verifyAddpathMutation
} from './DynamicDispatchAnalyzer'
import { getCachedOrExtractFileFieldPathIR } from './FieldPathExtractor'
import { ClassNameResolutionDeps, hasScopeDynamicTaint, resolveClassByName, resolveStaticReceiverClass } from './StaticReceiverTypeResolver'
import { boundStartup, capturedErrorHandler, fixtureDirectoryVisit, independentStartup, indexedTestSelection, testClass } from './ScopedExecution'
import { scanTestMethodFiles } from './TestMethodReferences'
import {
    findLocalReferencesAndDefinitions,
    RequestType,
    reportTelemetry
} from './SymbolSearchService'

export type ReferenceCompletenessStatus = 'complete' | 'partial' | 'unsupported'
export type ReferenceSymbolScope = 'file' | 'class' | 'workspace'

export type ReferenceCandidateCause =
    | 'conditional_import'
    | 'dynamic_dispatch'
    | 'inheritance'
    | 'unverified_reference'
    | 'ambiguous_reference'
    | 'script_argument_uncertain'
    | 'script_target_unresolved'
    | 'script_effects_unverified'
    | 'script_variable_conflict'
    | 'caller_variable_conflict'
    | 'script_scope_uncertain'

export interface ReferenceCandidateDiagnostic {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly causeCode: ReferenceCandidateCause
}

export interface UnresolvedCandidateInfo extends ReferenceCandidateDiagnostic {
    readonly reason: string
}

export interface ReferencesWithStatusResult {
    readonly locations: Location[]
    readonly status: ReferenceCompletenessStatus
    readonly reason?: string
    readonly failedFiles?: string[]
    readonly skippedFiles?: string[]
    readonly unresolvedCandidates?: UnresolvedCandidateInfo[]
    readonly symbolScope: ReferenceSymbolScope
}

export interface CrossFileReferencesDependencies {
    readonly fileInfoIndex: FileInfoIndex
    readonly documentManager: TextDocuments<TextDocument>
    readonly documentIndexer: DocumentIndexer
    readonly workspaceIndexer: WorkspaceIndexer
    readonly pathSynchronizer: PathSynchronizer
    readonly pathResolver: PathResolver
    readonly indexer: Indexer
    readonly requestType: RequestType
    readonly externalMetadataProvider?: ExternalClassMetadataProvider
    readonly classHierarchyIndex?: ClassHierarchyIndex
    readonly activePathDirs?: readonly string[]
    readonly matlabCwd?: string | null
    readonly workspaceIndexTimeoutMs?: number
    /** True on MATLAB R2019b+ (nested functions inherit enclosing imports); false on pre-R2019b. Defaults to true. */
    readonly inheritNestedImports?: boolean
    /** Optional tracked read view used by authoritative v6 navigation sessions (enforces committed-only source reads). */
    readonly trackedView?: TrackedFileInfoView
}

export interface SingleReferenceAttemptOptions {
    readonly includeContentHashes: boolean
    /** A settled workspace captured after flushing open documents in this attempt. */
    readonly preparedWorkspace?: WorkspaceIndexState
    /** Optional pre-resolved configuration for multi-hop callers sharing one attempt. */
    readonly preparedConfig?: Settings
    /** Optional pre-synchronized MATLAB path epoch for multi-hop callers sharing one attempt. */
    readonly preparedPathEpoch?: number
    /** Extends the search of the workspace to the code of apps and live scripts. */
    readonly packagedCode?: Pick<PackagedCodeReader, 'findMentions'>
}

export interface ReferenceCoverage {
    readonly status: 'complete' | 'partial'
    readonly symbolScope: ReferenceSymbolScope
    readonly failedFiles?: readonly string[]
    readonly skippedFiles?: readonly string[]
    readonly unresolvedCandidates?: readonly UnresolvedCandidateInfo[]
    readonly discoveryError?: string
}

interface ReferenceFindings {
    readonly occurrences: ReferenceOccurrenceCollector
    readonly coverage: ReferenceCoverage
}

export type SelectedDeclarationKind =
    | 'classdef'
    | 'constructor'
    | 'prototype'
    | 'external_method'
    | 'inline_method'
    | 'property'
    | 'property_accessor'
    | 'primary_function'
    | 'local_function'
    | 'nested_function'
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'global_var'
    | 'script_var'
    | 'enum_member'
    | 'lambda_param'
    | 'usage'

export type LocalFileTargetSubtype =
    | 'function_local_var'
    | 'nested_shared_var'
    | 'persistent_var'
    | 'local_function'
    | 'nested_function'

export interface TestMethodTargetDescriptor {
    readonly kind: 'test_method'
    readonly symbolScope: 'workspace'
    readonly selectedDeclarationKind: SelectedDeclarationKind
    readonly canonicalDefKey: string
    readonly classDefUri: string
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
    readonly name: string
    readonly declarations: Location[]
}

export type TargetDescriptor =
    | {
        readonly kind: 'none'
    }
    | TestMethodTargetDescriptor
    | {
        readonly kind: 'local_file'
        readonly symbolScope: 'file'
        readonly localSubtype: LocalFileTargetSubtype
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly symbolName?: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
        readonly unresolvedLocalCandidates?: readonly UnresolvedCandidateInfo[]
    }
    | {
        readonly kind: 'local_class'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefFolder?: string
        readonly memberName: string
        readonly memberKind: 'method' | 'property'
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'private_static_method'
        readonly symbolScope: 'class'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly classDefFolder?: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'unsupported'
        readonly symbolScope: ReferenceSymbolScope
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly reason: string
        readonly localLocations: Location[]
        readonly localDeclarations: Location[]
    }
    | {
        readonly kind: 'public_function'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'class'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalDefKey: string
        readonly defUri: string
        readonly name: string
        readonly packageName: string
        readonly qualifiedName: string
        readonly declarations: Location[]
    }
    | {
        readonly kind: 'static_method'
        readonly symbolScope: 'workspace'
        readonly selectedDeclarationKind: SelectedDeclarationKind
        readonly canonicalClassDefKey: string
        readonly classDefUri: string
        readonly className: string
        readonly packageName: string
        readonly qualifiedClassName: string
        readonly memberName: string
        readonly declarations: Location[]
    }

type WorkspaceTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'public_function' | 'class' | 'static_method' }
>

type StaticMethodTargetDescriptor = Extract<
TargetDescriptor,
{ kind: 'static_method' | 'private_static_method' }
>

export function isStaticMethodTarget (target: TargetDescriptor): target is StaticMethodTargetDescriptor {
    return target.kind === 'static_method' || target.kind === 'private_static_method'
}

interface ExternalUsageProbe {
    readonly kind: 'external_usage'
    readonly expressionComponents: NamedRange[]
    readonly selectedComponentIndex: number
    readonly enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly scopeImports: ScopeImportTable
    readonly sitePosition: Position
    readonly isFromClassReference: boolean
    readonly isAmbiguousSyntax: boolean
    readonly ambiguousImportReason?: string
}

type LocalTargetInspection = TargetDescriptor | ExternalUsageProbe

export interface PreparedFile {
    readonly shadowedPathBuiltins?: ReadonlySet<string>
    readonly fixtureRoot: string | null
    readonly verifiedClears: Set<string>
    readonly restoresPath: boolean
    readonly scopedRoot: string | null
    readonly setupRoot: string | null
    readonly visits: ReturnType<typeof privateDirectoryVisits>
    readonly key: string
    readonly uri: string
    readonly associatedClassKey: string | undefined
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex | null
    readonly ownedScopes: ScopedVisitContext[]
    readonly dynamic: FileDynamicDispatchAnalysis
    readonly inheritNestedImports: boolean
}

function belongsToClass (file: PreparedFile, classKey: string): boolean {
    return file.key === classKey || file.associatedClassKey === classKey
}

const MAX_SNAPSHOT_ATTEMPTS = 2

// ============================================================================
// Document & Scope Helpers
// ============================================================================

function collectDeduplicatedSortedReferences (locations: readonly Location[]): KeyedReference[] {
    const seen = new Map<string, KeyedReference>()
    for (const location of locations) {
        const reference = keyReference(location)
        if (!seen.has(reference.key)) {
            seen.set(reference.key, reference)
        }
    }
    return Array.from(seen.values()).sort(compareKeyedReferences)
}

function deduplicateAndSortLocations (locations: readonly Location[]): Location[] {
    return collectDeduplicatedSortedReferences(locations).map(reference => reference.location)
}

function filterDeclarationsIfExcluded (
    locations: readonly Location[],
    declarations: readonly Location[],
    includeDeclaration: boolean
): Location[] {
    const deduped = collectDeduplicatedSortedReferences(locations)
    if (includeDeclaration || declarations.length === 0) {
        return deduped.map(reference => reference.location)
    }
    const excluded = new Set(declarations.map(referenceLocationKey))
    return deduped.filter(reference => !excluded.has(reference.key)).map(reference => reference.location)
}

// ============================================================================
// Target Classification Helpers
// ============================================================================

function collectClassDeclarations (classdefCodeInfo: MatlabCodeInfo, classInfo: MatlabClassInfo): Location[] {
    const declarations: Location[] = []
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return declarations
    }

    declarations.push(Location.create(classdefCodeInfo.uri, classdefInfo.declarationNameId.range))

    const className = classdefInfo.declarationNameId.name
    const ctorInfo = classInfo.functionScopes.get(className)
    if (ctorInfo?.isConstructor === true) {
        if (ctorInfo.prototypeDeclaration != null) {
            declarations.push(Location.create(
                ctorInfo.prototypeDeclaration.uri,
                ctorInfo.prototypeDeclaration.declarationNameId.range
            ))
        }
        if (ctorInfo.functionScopeInfo != null) {
            declarations.push(Location.create(
                getScopeUri(ctorInfo.functionScopeInfo),
                ctorInfo.functionScopeInfo.declarationNameId.range
            ))
        }
    }

    return deduplicateAndSortLocations(declarations)
}

function collectMethodDeclarations (methodInfo: MatlabFunctionInfo): Location[] {
    const declarations: Location[] = []
    if (methodInfo.prototypeDeclaration != null) {
        declarations.push(Location.create(
            methodInfo.prototypeDeclaration.uri,
            methodInfo.prototypeDeclaration.declarationNameId.range
        ))
    }
    if (methodInfo.functionScopeInfo != null) {
        declarations.push(Location.create(
            getScopeUri(methodInfo.functionScopeInfo),
            methodInfo.functionScopeInfo.declarationNameId.range
        ))
    }
    return deduplicateAndSortLocations(declarations)
}

function buildClassTarget (
    classdefCodeInfo: MatlabCodeInfo,
    classInfo: MatlabClassInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const classdefInfo = classInfo.classdefInfo
    if (classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const declarations = collectClassDeclarations(classdefCodeInfo, classInfo)
    if (hasPrivateFolderSegment(classdefCodeInfo.uri)) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for classes inside private/ folders are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const name = classdefInfo.declarationNameId.name
    const packageName = classdefCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'class',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(classdefCodeInfo.uri),
        defUri: classdefCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations
    }
}

function buildPrimaryFunctionTarget (
    defCodeInfo: MatlabCodeInfo,
    fnScope: MatlabFunctionScopeInfo,
    selectedDeclarationKind: SelectedDeclarationKind,
    requestType: RequestType,
    localLocations: Location[] = [],
    localDeclarations: Location[] = []
): TargetDescriptor {
    const declLoc = Location.create(defCodeInfo.uri, fnScope.declarationNameId.range)
    const privateHelper = hasPrivateFolderSegment(defCodeInfo.uri)
    if (privateHelper && requestType !== RequestType.References) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind,
            reason: 'Mutating functions inside private/ folders is not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    const name = fnScope.declarationNameId.name
    // A primary function inside +pkg/private is invoked by its bare name.
    // Its identity comes from the enclosing file, never the name alone.
    const packageName = privateHelper ? '' : defCodeInfo.package
    const qualifiedName = packageName.length > 0 ? `${packageName}.${name}` : name

    return {
        kind: 'public_function',
        symbolScope: 'workspace',
        selectedDeclarationKind,
        canonicalDefKey: canonicalFileKey(defCodeInfo.uri),
        defUri: defCodeInfo.uri,
        name,
        packageName,
        qualifiedName,
        declarations: [declLoc]
    }
}

export function deriveClassDefFolder (classdefCodeInfo: MatlabCodeInfo): string | undefined {
    if (classdefCodeInfo.classDefFolder != null && classdefCodeInfo.classDefFolder.length > 0) {
        return classdefCodeInfo.classDefFolder
    }
    const fsPath = tryGetNormalizedFsPath(classdefCodeInfo.uri)
    if (fsPath != null) {
        const parentDir = dirnameNormalizedPath(fsPath)
        const baseName = parentDir.split(/[\\/]/).pop() ?? ''
        if (/^@[a-zA-Z]\w*$/.test(baseName)) {
            return toCanonicalFileUri(parentDir)
        }
    }
    return undefined
}

function classifyMethodTarget (
    methodInfo: MatlabFunctionInfo,
    methodName: string,
    associatedClassInfo: MatlabClassInfo | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind,
    trackedView?: TrackedFileInfoView,
    requestType?: RequestType,
    allowTestMethod: boolean = false
): TargetDescriptor {
    const classdefInfo = associatedClassInfo?.classdefInfo
    if (associatedClassInfo == null || classdefInfo == null) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Associated classdef declaration is missing or invalid.',
            localLocations,
            localDeclarations
        }
    }

    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    if (methodInfo.isConstructor) {
        const ctorKind: SelectedDeclarationKind = selectedDeclarationKind === 'usage' ? 'usage' : 'constructor'
        return buildClassTarget(classdefCodeInfo, associatedClassInfo, ctorKind, localLocations, localDeclarations)
    }

    const declarations = collectMethodDeclarations(methodInfo)
    const canonicalClassDefKey = canonicalFileKey(classdefCodeInfo.uri)
    const classDefFolder = deriveClassDefFolder(classdefCodeInfo)

    // Determine whether the enclosing `methods (...)` block in classdef is strictly `Access = private`.
    // Unprototyped `@Class` supplementary files default to public access in MATLAB.
    let memberPosInClassdef: Position | null = null
    if (
        methodInfo.prototypeDeclaration != null &&
        canonicalFileKey(methodInfo.prototypeDeclaration.uri) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.prototypeDeclaration.declarationNameId.range.start
    } else if (
        methodInfo.functionScopeInfo != null &&
        canonicalFileKey(getScopeUri(methodInfo.functionScopeInfo)) === canonicalClassDefKey
    ) {
        memberPosInClassdef = methodInfo.functionScopeInfo.declarationNameId.range.start
    }

    const classdefEntry = trackedView != null
        ? trackedView.getEntry(classdefCodeInfo.uri)
        : fileInfoIndex.getEntry(classdefCodeInfo.uri)
    const classdefSourceIndex = SourceIndex.forEntry(classdefEntry, documentManager, trackedView)
    const strictlyPrivateStatus = memberPosInClassdef != null
        ? classifyMethodStrictlyPrivateStatus(classdefSourceIndex, classdefInfo, memberPosInClassdef)
        : false

    if (methodInfo.isStaticMethod) {
        if (hasPrivateFolderSegment(classdefCodeInfo.uri)) {
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind,
                reason: 'Cross-file references for static methods inside private/ folders are not supported.',
                localLocations: localLocations.length > 0 ? localLocations : declarations,
                localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
            }
        }

        const className = classdefInfo.declarationNameId.name
        const packageName = classdefCodeInfo.package
        const qualifiedClassName = packageName.length > 0 ? `${packageName}.${className}` : className

        if (strictlyPrivateStatus === true) {
            return {
                kind: 'private_static_method',
                symbolScope: 'class',
                selectedDeclarationKind,
                canonicalClassDefKey,
                classDefUri: classdefCodeInfo.uri,
                classDefFolder,
                className,
                packageName,
                qualifiedClassName,
                memberName: methodName,
                declarations
            }
        }

        // Public, protected, access-list (?Friend), or undetermined-access static methods
        // are workspace-scoped so subclass and friend-class callers across files are found.
        return {
            kind: 'static_method',
            symbolScope: 'workspace',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefUri: classdefCodeInfo.uri,
            className,
            packageName,
            qualifiedClassName,
            memberName: methodName,
            declarations
        }
    }

    // Non-static method: ONLY strictly `Access = private` (or empty access list `Access = {}`)
    // is class-scoped. Authoritative source attribute parsing takes precedence over computeCodeData
    // `isPublic` (R2026b emits `isPublic = 1` for `Access = {}`).
    if (strictlyPrivateStatus === true) {
        return {
            kind: 'local_class',
            symbolScope: 'class',
            selectedDeclarationKind,
            canonicalClassDefKey,
            classDefFolder,
            memberName: methodName,
            memberKind: 'method',
            localLocations: localLocations.length > 0 ? localLocations : declarations,
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
        }
    }

    const fnScope = methodInfo.functionScopeInfo
    const methodAttrs = fnScope != null && classdefSourceIndex != null
        ? classifyMethodAttributes(classdefSourceIndex, classdefInfo, fnScope.declarationNameId.range.start)
        : null
    if (
        allowTestMethod &&
        requestType === RequestType.References &&
        strictlyPrivateStatus !== 'unknown' &&
        !methodInfo.hasPrototypeInfo &&
        !hasPrivateFolderSegment(classdefCodeInfo.uri) &&
        fnScope != null &&
        classdefSourceIndex != null &&
        testClass(classdefSourceIndex, fnScope) === classdefInfo &&
        methodAttrs?.accessLevel === 'public' &&
        methodAttrs.isAbstract === false
    ) {
        const className = classdefInfo.declarationNameId.name
        const packageName = classdefCodeInfo.package
        const qualifiedClassName = packageName.length > 0 ? `${packageName}.${className}` : className
        return {
            kind: 'test_method',
            symbolScope: 'workspace',
            selectedDeclarationKind,
            canonicalDefKey: canonicalClassDefKey,
            classDefUri: classdefCodeInfo.uri,
            className,
            packageName,
            qualifiedClassName,
            name: methodName,
            declarations: [Location.create(classdefCodeInfo.uri, fnScope.declarationNameId.range)]
        }
    }

    const reason = strictlyPrivateStatus === 'unknown'
        ? 'Cross-file references for class methods with undetermined access attributes are not supported.'
        : 'Cross-file references for public, protected, or access-list instance methods are not supported because MATLAB receiver types are dynamic.'

    return {
        kind: 'unsupported',
        symbolScope: 'class',
        selectedDeclarationKind,
        reason,
        localLocations: localLocations.length > 0 ? localLocations : declarations,
        localDeclarations: localDeclarations.length > 0 ? localDeclarations : declarations
    }
}

function classifyPropertyTarget (
    prop: ScopedNamedRange,
    classdefInfo: MatlabClassdefInfo,
    classdefEntry: Readonly<FileIndexEntry> | undefined,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    selectedDeclarationKind: SelectedDeclarationKind,
    trackedView?: TrackedFileInfoView
): TargetDescriptor {
    const classdefSourceIndex = SourceIndex.forEntry(classdefEntry, documentManager, trackedView)
    const { isConstant, isStrictlyPrivateAccess } = classifyPropertyAttributes(classdefSourceIndex, classdefInfo, prop)
    const classdefCodeInfo = classdefInfo.parentScope.codeInfo
    const declLoc = Location.create(classdefCodeInfo.uri, prop.range)
    const locs = localLocations.length > 0 ? localLocations : [declLoc]
    const decls = localDeclarations.length > 0 ? localDeclarations : [declLoc]

    if (isConstant === true) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class constant properties are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    if (isConstant === 'unknown' || isStrictlyPrivateAccess === 'unknown') {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for class properties with undetermined attributes are not supported.',
            localLocations: locs,
            localDeclarations: decls
        }
    }
    // Authoritative source attribute parsing governs strict privacy because live MATLAB R2026b
    // `computeCodeData.p` misclassifies both `GetAccess=private, SetAccess=public` (`isPublic=0`)
    // and `Access={}` / `GetAccess={}, SetAccess={}` (`isPublic=1`).
    if (!isStrictlyPrivateAccess) {
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind,
            reason: 'Cross-file references for public, protected, or externally accessible instance properties are not supported because MATLAB receiver types are dynamic.',
            localLocations: locs,
            localDeclarations: decls
        }
    }

    return {
        kind: 'local_class',
        symbolScope: 'class',
        selectedDeclarationKind,
        canonicalClassDefKey: canonicalFileKey(classdefCodeInfo.uri),
        classDefFolder: deriveClassDefFolder(classdefCodeInfo),
        memberName: prop.name,
        memberKind: 'property',
        localLocations: locs,
        localDeclarations: decls
    }
}

function hasSingleWholeVarDefinition (
    scope: MatlabFunctionScopeInfo,
    varName: string
): boolean {
    const definitions = scope.variables.get(varName)?.definitions
    return definitions != null && definitions.filter(d => d.components.length === 1).length === 1
}

function isGuaranteedClassInstanceReceiver (
    scope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex?: SourceIndex | null,
    classdefInfo?: MatlabClassdefInfo
): boolean {
    if (getDirectPresumedClassInstanceName(scope) !== varName) {
        return false
    }
    if (scope.functionInfo.isConstructor) {
        return true
    }
    if (varName === 'varargin' || sourceIndex == null) {
        return false
    }
    if (hasSingleExplicitParameter(sourceIndex, scope, varName)) {
        return true
    }
    // Parameterized `methods (Test)` methods on a concrete `matlab.unittest.TestCase` subclass
    // always receive the TestCase instance as explicit parameter 1 (rejecting leading `~`).
    if (classdefInfo != null && isExplicitFirstParameter(sourceIndex, scope, varName) && testClass(sourceIndex, scope) === classdefInfo) {
        return true
    }
    return false
}

function hasTrailingAtOperator (source: SourceIndex | null, afterPos: Position): boolean {
    if (source == null) {
        return false
    }
    const text = source.text
    let i = source.positionToOffset(afterPos)
    while (i < text.length) {
        const ch = text[i]
        if (ch === ' ' || ch === '\t') {
            i += 1
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i + 3)
            if (nl < 0) {
                return false
            }
            i = nl + 1
            continue
        }
        return ch === '@'
    }
    return false
}

function hasDescendantNestedWriteToVar (
    parentScope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    for (const nestedInfo of parentScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, nestedScope).has(varName)) {
            continue
        }
        const varInfo = nestedScope.variables.get(varName)
        if (varInfo?.definitions.some(d => d.components.length === 1) === true) {
            return true
        }
        if (hasDescendantNestedWriteToVar(nestedScope, varName, sourceIndex)) {
            return true
        }
    }
    return false
}

function hasDescendantNestedReferenceToVar (
    parentScope: MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    for (const nestedInfo of parentScope.functionScopes.values()) {
        const nestedScope = nestedInfo.functionScopeInfo
        if (nestedScope == null) {
            continue
        }
        if (functionScopeHasShadowingDeclaration(nestedScope, varName, true)) {
            continue
        }
        if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, nestedScope).has(varName)) {
            continue
        }
        const varInfo = nestedScope.variables.get(varName)
        if (varInfo != null && (varInfo.references.length > 0 || varInfo.definitions.length > 0)) {
            return true
        }
        if (hasDescendantNestedReferenceToVar(nestedScope, varName, sourceIndex)) {
            return true
        }
    }
    return false
}

function mergeUniqueLocations (
    base: readonly Location[],
    extra: readonly Location[]
): Location[] {
    if (extra.length === 0) {
        return [...base]
    }
    const merged: Location[] = []
    const seen = new Set<string>()
    for (const locations of [base, extra]) {
        for (const loc of locations) {
            const key = referenceLocationKey(loc)
            if (!seen.has(key)) {
                seen.add(key)
                merged.push(loc)
            }
        }
    }
    return merged
}

function isRangeInImportStatement (
    ctx: ScopedVisitContext,
    range: Range,
    sourceIndex: SourceIndex | null
): boolean {
    for (const item of ctx.importTable.getPhysicalImportItems()) {
        for (const comp of item.components) {
            if (isPositionWithinRange(range.start, comp.range)) {
                return true
            }
        }
    }
    if (sourceIndex == null) {
        return false
    }
    const importRefs = ctx.scope.functionOrUnboundReferences.get('import')?.references
    if (importRefs == null || importRefs.length === 0) {
        return false
    }
    const targetOffset = sourceIndex.positionToOffset(range.start)
    for (const impRef of importRefs) {
        if (impRef.components.length !== 1 || impRef.components[0].name !== 'import') {
            continue
        }
        const impEnd = sourceIndex.positionToOffset(impRef.range.end)
        if (impEnd > targetOffset) {
            continue
        }
        let isTerminated = false
        for (let idx = impEnd; idx < targetOffset; idx++) {
            const ch = sourceIndex.text[idx]
            if (ch === ';' || ch === ',' || ch === '%' || ch === '(') {
                isTerminated = true
                break
            }
            if (sourceIndex.text.startsWith('...', idx)) {
                const nl = sourceIndex.text.indexOf('\n', idx + 3)
                if (nl < 0 || nl >= targetOffset) {
                    isTerminated = true
                    break
                }
                idx = nl
                continue
            }
            if (ch === '\n') {
                isTerminated = true
                break
            }
        }
        if (!isTerminated) {
            return true
        }
    }
    return false
}

function scopeHasDirectVariableBinding (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    varName: string,
    sourceIndex: SourceIndex | null
): boolean {
    if (scope instanceof MatlabGlobalScopeInfo) {
        return scope.variables.has(varName) || scope.globals.has(varName)
    }
    return (
        scope.variables.has(varName) ||
        scope.globals.has(varName) ||
        scope.inputArgs.has(varName) ||
        scope.outputArgs.has(varName) ||
        (sourceIndex != null && parsePersistentDeclarations(sourceIndex, scope).has(varName))
    )
}

function hasEnclosingVariableBinding (
    varName: string,
    ctx: ScopedVisitContext,
    sourceIndex: SourceIndex | null,
    inheritNestedImports: boolean
): boolean {
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        return scopeHasDirectVariableBinding(ctx.scope, varName, sourceIndex)
    }
    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
    for (let i = scopeChain.length - 1; i >= 0; i--) {
        if (scopeHasDirectVariableBinding(scopeChain[i], varName, sourceIndex)) {
            return true
        }
        // On R2019b+, an own exact import suppresses unshared outer variables.
        // On pre-R2019b (`!inheritNestedImports`), enclosing variables/params/globals/persistents
        // ALWAYS outrank nested exact and wildcard imports.
        if (inheritNestedImports && importChain[i].getOwnExactByAlias().has(varName)) {
            return false
        }
    }
    return false
}

function collectReleaseAwareVariableLocations (
    varName: string,
    enclosingScope: MatlabFunctionScopeInfo,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo,
    sourceIndex: SourceIndex | null,
    inheritNestedImports: boolean
): { locations: Location[], declarations: Location[], hasDescendantUnboundRef: boolean } {
    let ownerScope: MatlabFunctionScopeInfo = enclosingScope
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (cur.inputArgs.has(varName) || cur.outputArgs.has(varName)) {
            ownerScope = cur
            break
        }
        if (cur.globals.has(varName)) {
            return { locations: [], declarations: [], hasDescendantUnboundRef: false }
        }
        const hasDef = (cur.variables.get(varName)?.definitions.length ?? 0) > 0
        const isPersistentHere = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(varName)
        if (hasDef || isPersistentHere) {
            ownerScope = cur
            if (isPersistentHere) {
                break
            }
        } else if (cur.variables.has(varName)) {
            ownerScope = cur
        }
    }

    const ctxByScope = new Map<MatlabFunctionScopeInfo, ScopedVisitContext>()
    for (const ctx of ownedScopes) {
        if (ctx.scope instanceof MatlabFunctionScopeInfo) {
            ctxByScope.set(ctx.scope, ctx)
        }
    }

    const locations: Location[] = []
    const declarations: Location[] = []
    const seenLocs = new Set<string>()
    const seenDecls = new Set<string>()
    let hasDescendantUnboundRef = false

    const addLoc = (r: Range): void => {
        const k = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
        if (!seenLocs.has(k)) {
            seenLocs.add(k)
            locations.push(Location.create(codeInfo.uri, r))
        }
    }
    const addDecl = (r: Range): void => {
        const k = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
        if (!seenDecls.has(k)) {
            seenDecls.add(k)
            declarations.push(Location.create(codeInfo.uri, r))
        }
        addLoc(r)
    }

    const sweep = (scope: MatlabFunctionScopeInfo, isRoot: boolean, suppressedByExactImport: boolean): void => {
        if (!isRoot) {
            if (scope.inputArgs.has(varName) || scope.outputArgs.has(varName) || scope.globals.has(varName)) {
                return
            }
            if (sourceIndex != null && parsePersistentDeclarations(sourceIndex, scope).has(varName)) {
                return
            }
        }

        const varInfo = scope.variables.get(varName)
        if (varInfo != null) {
            for (const def of varInfo.definitions) {
                if (def.components.length > 0 && def.components[0].name === varName) {
                    addDecl(def.components[0].range)
                }
            }
            for (const ref of varInfo.references) {
                if (ref.components.length > 0 && ref.components[0].name === varName) {
                    addLoc(ref.components[0].range)
                }
            }
        }

        if (sourceIndex != null) {
            const pRanges = parsePersistentDeclarations(sourceIndex, scope).get(varName)
            if (pRanges != null) {
                for (const pRange of pRanges) {
                    addDecl(pRange)
                }
            }
        }

        const scopeCtx = ctxByScope.get(scope)
        const suppressedHere =
            !isRoot &&
            inheritNestedImports &&
            (suppressedByExactImport || scopeCtx?.importTable.getOwnExactByAlias().has(varName) === true) &&
            !scope.variables.has(varName)

        if (!suppressedHere) {
            const unboundRefs = scope.functionOrUnboundReferences.get(varName)?.references ?? []
            for (const ref of unboundRefs) {
                if (ref.components.length === 0 || ref.components[0].name !== varName) {
                    continue
                }
                if (scopeCtx != null && isRangeInImportStatement(scopeCtx, ref.components[0].range, sourceIndex)) {
                    continue
                }
                if (sourceIndex != null && recoverDottedChainAt(sourceIndex, ref.components).isFunctionHandle) {
                    continue
                }
                addLoc(ref.components[0].range)
                if (!isRoot) {
                    hasDescendantUnboundRef = true
                }
            }
        }

        for (const nestedFn of scope.functionScopes.values()) {
            if (nestedFn.functionScopeInfo != null) {
                sweep(nestedFn.functionScopeInfo, false, suppressedHere)
            }
        }
    }

    sweep(ownerScope, true, false)
    return { locations, declarations, hasDescendantUnboundRef }
}

function classifyVariableTarget (
    varName: string,
    enclosingScope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    localLocations: Location[],
    localDeclarations: Location[],
    hasDescendantUnboundRef: boolean = false
): TargetDescriptor {
    if (enclosingScope instanceof MatlabGlobalScopeInfo) {
        if (enclosingScope.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        return {
            kind: 'unsupported',
            symbolScope: 'workspace',
            selectedDeclarationKind: 'script_var',
            reason: `Cross-file references for top-level script variable "${varName}" are not supported because MATLAB scripts share their caller or base workspace.`,
            localLocations,
            localDeclarations
        }
    }

    // Function scope: mirror MATLAB lexical/global/persistent binding across nested function chains
    let ownerScope: MatlabFunctionScopeInfo = enclosingScope
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (cur.inputArgs.has(varName) || cur.outputArgs.has(varName)) {
            ownerScope = cur
            break
        }
        if (cur.globals.has(varName)) {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'global_var',
                reason: `Cross-file references for global variable "${varName}" are not supported because MATLAB globals are shared across all functions and scripts declaring the same name.`,
                localLocations,
                localDeclarations
            }
        }
        const hasDef = (cur.variables.get(varName)?.definitions.length ?? 0) > 0
        const isPersistentHere = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(varName)
        if (hasDef || isPersistentHere) {
            ownerScope = cur
            if (isPersistentHere) {
                break
            }
        } else if (cur.variables.has(varName)) {
            ownerScope = cur
        }
    }

    const isPersistent = sourceIndex != null && parsePersistentDeclarations(sourceIndex, ownerScope).has(varName)
    if (isPersistent) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'persistent_var',
            selectedDeclarationKind: 'persistent_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    const isNestedShared = ownerScope !== enclosingScope ||
        hasDescendantUnboundRef ||
        hasDescendantNestedReferenceToVar(ownerScope, varName, sourceIndex)

    if (isNestedShared) {
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: 'nested_shared_var',
            selectedDeclarationKind: 'nested_shared_var',
            symbolName: varName,
            localLocations,
            localDeclarations
        }
    }

    return {
        kind: 'local_file',
        symbolScope: 'file',
        localSubtype: 'function_local_var',
        selectedDeclarationKind: 'function_local_var',
        symbolName: varName,
        localLocations,
        localDeclarations
    }
}

function resolveVarMemberInClass (
    varRef: Identifier,
    selectedComponentIndex: number,
    enclosingScope: MatlabFunctionScopeInfo,
    codeInfo: MatlabCodeInfo,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    trackedView?: TrackedFileInfoView,
    sourceIndex: SourceIndex | null = null,
    requestType?: RequestType,
    isDefinition: boolean = false
): TargetDescriptor | null {
    if (selectedComponentIndex <= 0 || varRef.components.length < 2) {
        return null
    }
    const firstComponentName = varRef.components[0].name
    for (
        let cur: FunctionParentScope = enclosingScope;
        cur instanceof MatlabFunctionScopeInfo;
        cur = cur.parentScope
    ) {
        if (functionScopeHasShadowingDeclaration(cur, firstComponentName, true)) {
            if (getDirectPresumedClassInstanceName(cur) === firstComponentName) {
                const memberName = varRef.components[1].name
                const classInfo = codeInfo.associatedClassInfo
                const classdefInfo = classInfo?.classdefInfo
                if (classInfo != null && classdefInfo != null) {
                    const prop = classInfo.properties.get(memberName)
                    if (prop != null) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for nested member access on properties are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        const classdefEntry = trackedView != null
                            ? trackedView.getEntry(classdefInfo.parentScope.codeInfo.uri)
                            : fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
                        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage', trackedView)
                    }
                    const method = classInfo.functionScopes.get(memberName)
                    if (method != null && !method.isConstructor) {
                        if (selectedComponentIndex > 1) {
                            return {
                                kind: 'unsupported',
                                symbolScope: 'file',
                                selectedDeclarationKind: 'usage',
                                reason: 'Cross-file references for chained member access are not supported because receiver types are dynamic.',
                                localLocations,
                                localDeclarations
                            }
                        }
                        const chain = sourceIndex != null ? recoverDottedChainAt(sourceIndex, varRef.components) : null
                        const allowTestMethod =
                            !isDefinition &&
                            cur === enclosingScope &&
                            cur.parentScope === classdefInfo &&
                            isGuaranteedClassInstanceReceiver(cur, firstComponentName, sourceIndex, classdefInfo) &&
                            hasSingleWholeVarDefinition(cur, firstComponentName) &&
                            !hasDescendantNestedWriteToVar(cur, firstComponentName, sourceIndex) &&
                            chain?.hasChainedAccessAfterCallOrIndex !== true &&
                            chain?.hasDynamicMemberAccess !== true &&
                            chain?.parseAmbiguous !== true
                        return classifyMethodTarget(
                            method,
                            memberName,
                            classInfo,
                            fileInfoIndex,
                            documentManager,
                            localLocations,
                            localDeclarations,
                            'usage',
                            trackedView,
                            requestType,
                            allowTestMethod
                        )
                    }
                }
            }
            break
        }
    }
    return null
}

export type LocalFunctionOrMethodBinding =
    | { kind: 'function', fnInfo: MatlabFunctionInfo }
    | { kind: 'method', methodInfo: MatlabFunctionInfo, name: string }
    | { kind: 'ambiguous_import', reason: string }
    | null

/**
 * Checks whether a bare function/unbound name is bound locally in `scope` (either
 * by a local/nested function declaration or by a function-syntax instance method call),
 * respecting MathWorks Function Precedence Order:
 * explicit `import` > outer nested / file-local functions > wildcard `import` > object methods,
 * while a direct nested function inside an inner scope overrides an outer inherited `import`.
 *
 * Returns `{ kind: 'ambiguous_import', reason }` whenever an own or intervening
 * ambiguous `import` (e.g. dynamic `import(pkg)`, conditional `import`, or `clear import`)
 * prevents definite local/nested binding.
 */
function isCallableLocallyInFile (
    fnInfo: MatlabFunctionInfo | undefined,
    codeInfo: MatlabCodeInfo
): fnInfo is MatlabFunctionInfo & { readonly functionScopeInfo: MatlabFunctionScopeInfo } {
    return fnInfo?.functionScopeInfo != null &&
        !fnInfo.isMethod &&
        !(fnInfo.isPublic && codeInfo.package.length > 0)
}

function findLocalFunctionOrMethodBinding (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    inheritNestedImports: boolean = true
): LocalFunctionOrMethodBinding {
    // Top-level script: explicit import (or own ambiguous import, or pre-R2019b wildcard) prevents definite local binding
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (ctx.importTable.getOwnExactByAlias().has(name)) {
            return null
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        const callableGlobalFn = isCallableLocallyInFile(globalFn, codeInfo) ? globalFn : undefined
        if (ctx.importTable.hasOwnAmbiguity) {
            return {
                kind: 'ambiguous_import',
                reason: ctx.importTable.getScopeImports().ambiguityReasons.join(' ')
            }
        }
        if (!inheritNestedImports && ctx.importTable.getScopeImports().wildcardPrefixes.length > 0 && callableGlobalFn != null) {
            return {
                kind: 'ambiguous_import',
                reason: `Pre-R2019b wildcard import (${ctx.importTable.getScopeImports().wildcardPrefixes.map(p => `${p}.*`).join(', ')}) outranks local function "${name}".`
            }
        }
        if (callableGlobalFn != null) {
            return { kind: 'function', fnInfo: callableGlobalFn }
        }
        return null
    }

    // 1. Walk innermost -> outermost function scopes: at each lexical level, check own
    //    explicit import AND own ambiguity (and pre-R2019b own wildcard imports) BEFORE accepting
    //    a direct or outer nested/local binding.
    let firstArgDeclared = false
    let presumedClassInstance = false
    let ambiguousImportReason: string | null = null

    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        const importsApplyHere = inheritNestedImports || i === scopeChain.length - 1
        if (importsApplyHere && fnImports.getOwnExactByAlias().has(name)) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            // Same-scope conflict with a direct nested function is already flagged in fnImports.hasOwnAmbiguity
            if (fnImports.hasOwnAmbiguity && fnScope.functionScopes.has(name)) {
                return { kind: 'ambiguous_import', reason: fnImports.getScopeImports().ambiguityReasons.join(' ') }
            }
            return null
        }
        if (!inheritNestedImports && i === scopeChain.length - 1 && fnImports.getScopeImports().wildcardPrefixes.length > 0 && ambiguousImportReason == null) {
            ambiguousImportReason = `Pre-R2019b wildcard import (${fnImports.getScopeImports().wildcardPrefixes.map(p => `${p}.*`).join(', ')}) outranks nested/local function "${name}".`
        }
        if (importsApplyHere && fnImports.hasOwnAmbiguity && ambiguousImportReason == null) {
            ambiguousImportReason = fnImports.getScopeImports().ambiguityReasons.join(' ')
        }
        const nested = fnScope.functionScopes.get(name)
        if (nested?.functionScopeInfo != null) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'function', fnInfo: nested }
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            if (getDirectPresumedClassInstanceName(fnScope) === firstArgIdName) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    // 2. Check global scope functions (unpacked primary + local helpers in this file)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (isCallableLocallyInFile(globalFn, codeInfo)) {
        if (ambiguousImportReason != null) {
            return { kind: 'ambiguous_import', reason: ambiguousImportReason }
        }
        return { kind: 'function', fnInfo: globalFn }
    }

    // 3. Check function-syntax method call (`methodName(obj, ...)`)
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            if (ambiguousImportReason != null) {
                return { kind: 'ambiguous_import', reason: ambiguousImportReason }
            }
            return { kind: 'method', methodInfo: method, name }
        }
    }

    return null
}

/**
 * Collects bare calls to `fnName` within scopes reachable from `containerScope` that
 * could resolve to the local/nested function `fnName` at runtime but cannot be statically
 * confirmed because of an own or intervening ambiguous `import` statement.
 */
function collectAmbiguousLocalFunctionCandidates (
    fnName: string,
    containerScope: FunctionParentScope,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo,
    inheritNestedImports: boolean = true
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []

    for (const ctx of ownedScopes) {
        if (!(containerScope instanceof MatlabGlobalScopeInfo) && !(containerScope instanceof MatlabClassdefInfo)) {
            if (!(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            const inContainer = ctx.scope === containerScope ||
                ctx.parentFunctionScopes.includes(containerScope)
            if (!inContainer) {
                continue
            }
        }

        const refs = ctx.scope.functionOrUnboundReferences.get(fnName)?.references ?? []
        if (refs.length === 0) {
            continue
        }

        for (const ref of refs) {
            if (ref.components.length !== 1 || ref.components[0].name !== fnName) {
                continue
            }
            const binding = findLocalFunctionOrMethodBinding(fnName, ref.firstArgIdName, ctx, codeInfo, inheritNestedImports)
            if (binding?.kind === 'ambiguous_import') {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: ref.components[0].range,
                    expression: fnName,
                    reason: binding.reason
                })
            }
        }
    }

    return unresolved
}

function collectReleaseAwareLocalFunctionLocations (
    fnScope: MatlabFunctionScopeInfo,
    fnName: string,
    ownedScopes: readonly ScopedVisitContext[],
    codeInfo: MatlabCodeInfo,
    inheritNestedImports: boolean = true
): Location[] {
    const locations: Location[] = [Location.create(codeInfo.uri, fnScope.declarationNameId.range)]
    const seen = new Set<string>([
        `${fnScope.declarationNameId.range.start.line}:${fnScope.declarationNameId.range.start.character}-${fnScope.declarationNameId.range.end.line}:${fnScope.declarationNameId.range.end.character}`
    ])
    const containerScope = fnScope.parentScope

    for (const ctx of ownedScopes) {
        if (!(containerScope instanceof MatlabGlobalScopeInfo) && !(containerScope instanceof MatlabClassdefInfo)) {
            if (!(ctx.scope instanceof MatlabFunctionScopeInfo)) {
                continue
            }
            const inContainer = ctx.scope === containerScope ||
                ctx.parentFunctionScopes.includes(containerScope)
            if (!inContainer) {
                continue
            }
        }

        const refs = ctx.scope.functionOrUnboundReferences.get(fnName)?.references ?? []
        for (const ref of refs) {
            if (ref.components.length !== 1 || ref.components[0].name !== fnName) {
                continue
            }
            const binding = findLocalFunctionOrMethodBinding(fnName, ref.firstArgIdName, ctx, codeInfo, inheritNestedImports)
            if (binding?.kind === 'function' && binding.fnInfo.functionScopeInfo === fnScope) {
                const r = ref.components[0].range
                const rk = `${r.start.line}:${r.start.character}-${r.end.line}:${r.end.character}`
                if (!seen.has(rk)) {
                    seen.add(rk)
                    locations.push(Location.create(codeInfo.uri, r))
                }
            }
        }
    }

    return locations
}

/**
 * Inspects the cursor position in `uri` using ONLY the already-indexed file AST
 * and normalized source (no workspace barrier or PathResolver calls yet).
 * Returns either a finalized `TargetDescriptor` (for local/class/declaration/unsupported
 * targets) or an `ExternalUsageProbe` that requires PathResolver + workspace resolution.
 */
export function inspectTargetLocally (
    uri: string,
    position: Position,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    requestType: RequestType,
    inheritNestedImports: boolean = true,
    trackedView?: TrackedFileInfoView
): LocalTargetInspection {
    const entry = trackedView != null ? trackedView.getEntry(uri) : fileInfoIndex.getEntry(uri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (codeInfo == null) {
        return { kind: 'none' }
    }

    const sourceIndex = SourceIndex.forEntry(entry, documentManager, trackedView)
    const localRes = findLocalReferencesAndDefinitions(uri, position, fileInfoIndex, documentManager, requestType, trackedView)
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const classScope = codeInfo.globalScopeInfo.classScope
    const classdefInfo = classScope?.classdefInfo

    // 1. Inside classdef block: check classdef name, prototypes, enumerations, properties
    if (classScope != null && classdefInfo != null && isPositionWithinRange(position, classdefInfo.range)) {
        if (isPositionWithinRange(position, classdefInfo.declarationNameId.range)) {
            return buildClassTarget(codeInfo, classScope, 'classdef', localLocations, localDeclarations)
        }

        // Check method prototypes declared in this classdef file
        for (const [methodName, methodInfo] of classScope.functionScopes.entries()) {
            const proto = methodInfo.prototypeDeclaration
            if (
                proto != null &&
                canonicalFileKey(proto.uri) === canonicalFileKey(codeInfo.uri) &&
                isPositionWithinRange(position, proto.declarationNameId.range)
            ) {
                return classifyMethodTarget(methodInfo, methodName, classScope, fileInfoIndex, documentManager, localLocations, localDeclarations, 'prototype', trackedView)
            }
        }

        // Check enumeration members (explicitly unsupported)
        for (const enumInfo of classScope.enumerations.values()) {
            if (isPositionWithinRange(position, enumInfo.range)) {
                const declLoc = Location.create(codeInfo.uri, enumInfo.range)
                return {
                    kind: 'unsupported',
                    symbolScope: 'class',
                    selectedDeclarationKind: 'enum_member',
                    reason: 'Cross-file references for class enumeration members are not supported.',
                    localLocations: [declLoc],
                    localDeclarations: [declLoc]
                }
            }
        }

        // Check properties (constant / public / protected / access-list -> unsupported; strictly private non-constant -> local_class)
        for (const prop of classScope.properties.values()) {
            if (isPositionWithinRange(position, prop.range)) {
                return classifyPropertyTarget(prop, classdefInfo, entry, documentManager, localLocations, localDeclarations, 'property', trackedView)
            }
        }
    }

    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
    const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

    // 2. Check function / method declaration name in the enclosing function scope
    if (
        enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
        isPositionWithinRange(position, enclosingCtx.scope.declarationNameId.range)
    ) {
        const fnScope = enclosingCtx.scope
        const fnName = fnScope.declarationNameId.name
        if (fnName.includes('.')) {
            const declLoc = Location.create(codeInfo.uri, fnScope.declarationNameId.range)
            return {
                kind: 'unsupported',
                symbolScope: 'class',
                selectedDeclarationKind: 'property_accessor',
                reason: 'Cross-file references for property access or converter methods are not supported.',
                localLocations: [declLoc],
                localDeclarations: [declLoc]
            }
        }

        if (fnScope.functionInfo.isMethod) {
            const methodDeclKind: SelectedDeclarationKind = fnScope.functionInfo.isConstructor
                ? 'constructor'
                : (fnScope.parentScope instanceof MatlabClassdefInfo ? 'inline_method' : 'external_method')
            return classifyMethodTarget(
                fnScope.functionInfo,
                fnName,
                codeInfo.associatedClassInfo,
                fileInfoIndex,
                documentManager,
                localLocations,
                localDeclarations,
                methodDeclKind,
                trackedView,
                requestType,
                methodDeclKind === 'inline_method'
            )
        }

        if (fnScope.functionInfo.isPublic) {
            return buildPrimaryFunctionTarget(codeInfo, fnScope, 'primary_function', requestType, localLocations, localDeclarations)
        }

        const isNestedFn = fnScope.parentScope instanceof MatlabFunctionScopeInfo
        const unresolvedLocalCandidates = collectAmbiguousLocalFunctionCandidates(
            fnName,
            fnScope.parentScope,
            ownedScopes,
            codeInfo,
            inheritNestedImports
        )
        const releaseAwareLocalLocations = collectReleaseAwareLocalFunctionLocations(
            fnScope,
            fnName,
            ownedScopes,
            codeInfo,
            inheritNestedImports
        )
        const declLoc = Location.create(codeInfo.uri, fnScope.declarationNameId.range)
        return {
            kind: 'local_file',
            symbolScope: 'file',
            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
            selectedDeclarationKind: isNestedFn ? 'nested_function' : 'local_function',
            symbolName: fnName,
            localLocations: releaseAwareLocalLocations,
            localDeclarations: [declLoc],
            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
        }
    }

    // 3. Check variables in enclosing scope (definitions, references, and `persistent` declarations)
    for (const varInfo of enclosingCtx.scope.variables.values()) {
        for (const [isDef, list] of [[true, varInfo.definitions], [false, varInfo.references]] as const) {
            for (const varOccurrence of list) {
                if (!isPositionWithinRange(position, varOccurrence.range)) {
                    continue
                }
                const selectedIdx = varOccurrence.components.findIndex(c => isPositionWithinRange(position, c.range))
                if (selectedIdx < 0) {
                    continue
                }
                if (selectedIdx === 0) {
                    const varName = varOccurrence.components[0].name
                    let effectiveLocations = localLocations
                    let effectiveDeclarations = localDeclarations
                    let hasDescendantUnboundRef = false
                    if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                        const releaseAware = collectReleaseAwareVariableLocations(
                            varName,
                            enclosingCtx.scope,
                            ownedScopes,
                            codeInfo,
                            sourceIndex,
                            inheritNestedImports
                        )
                        effectiveLocations = mergeUniqueLocations(localLocations, releaseAware.locations)
                        effectiveDeclarations = mergeUniqueLocations(localDeclarations, releaseAware.declarations)
                        hasDescendantUnboundRef = releaseAware.hasDescendantUnboundRef
                    }
                    return classifyVariableTarget(
                        varName,
                        enclosingCtx.scope,
                        sourceIndex,
                        effectiveLocations,
                        effectiveDeclarations,
                        hasDescendantUnboundRef
                    )
                }
                if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                    const resolvedMember = resolveVarMemberInClass(
                        varOccurrence,
                        selectedIdx,
                        enclosingCtx.scope,
                        codeInfo,
                        fileInfoIndex,
                        documentManager,
                        localLocations,
                        localDeclarations,
                        trackedView,
                        sourceIndex,
                        requestType,
                        isDef
                    )
                    if (resolvedMember != null) {
                        return resolvedMember
                    }
                }
                return {
                    kind: 'unsupported',
                    symbolScope: 'file',
                    selectedDeclarationKind: 'usage',
                    reason: 'Cross-file references for untyped dotted member access are not supported because MATLAB receiver types are dynamic.',
                    localLocations,
                    localDeclarations
                }
            }
        }
    }

    if (sourceIndex != null && enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
        const persistentDecls = parsePersistentDeclarations(sourceIndex, enclosingCtx.scope)
        for (const [pName, pRanges] of persistentDecls.entries()) {
            if (pRanges.some(r => isPositionWithinRange(position, r))) {
                const releaseAware = collectReleaseAwareVariableLocations(
                    pName,
                    enclosingCtx.scope,
                    ownedScopes,
                    codeInfo,
                    sourceIndex,
                    inheritNestedImports
                )
                return classifyVariableTarget(
                    pName,
                    enclosingCtx.scope,
                    sourceIndex,
                    mergeUniqueLocations(localLocations, releaseAware.locations),
                    mergeUniqueLocations(localDeclarations, releaseAware.declarations),
                    releaseAware.hasDescendantUnboundRef
                )
            }
        }
    }

    // 4. Check classReferences + Dot-Member Recovery (e.g., LocalClass.staticMethod, PropProbe.CONST_A, ColorEnum.Red)
    const assocClassInfo = classScope ?? codeInfo.associatedClassInfo
    const assocClassdefInfo = assocClassInfo?.classdefInfo
    const assocClassdefEntry = assocClassdefInfo != null
        ? (trackedView != null
                ? trackedView.getEntry(assocClassdefInfo.parentScope.codeInfo.uri)
                : fileInfoIndex.getEntry(assocClassdefInfo.parentScope.codeInfo.uri))
        : undefined
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            if (sourceIndex != null) {
                const recovered = recoverClassRefMember(sourceIndex, classRef)
                if (recovered.trailingComponents.length > 0) {
                    const trailingIdx = recovered.trailingComponents.findIndex(c => isPositionWithinRange(position, c.range))
                    if (trailingIdx >= 0) {
                        // Fast-path: non-packaged self-class member access inside the defining class or @Class folder
                        if (
                            trailingIdx === 0 &&
                            assocClassInfo != null &&
                            assocClassdefInfo != null &&
                            assocClassdefInfo.declarationNameId.name === classRef.name &&
                            assocClassdefInfo.parentScope.codeInfo.package.length === 0 &&
                            assocClassdefEntry != null
                        ) {
                            const selfMember = classifyMemberInDefinitionFile(
                                assocClassdefEntry,
                                recovered.trailingComponents[0].name,
                                fileInfoIndex,
                                documentManager,
                                localLocations,
                                localDeclarations,
                                trackedView
                            )
                            if (selfMember != null) {
                                return selfMember
                            }
                        }
                        const prefixComponents = splitClassRefComponents(sourceIndex, classRef)
                        const allComponents = [...prefixComponents, ...recovered.trailingComponents]
                        const selectedIdx = prefixComponents.length + trailingIdx
                        const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                        return {
                            kind: 'external_usage',
                            expressionComponents: allComponents,
                            selectedComponentIndex: selectedIdx,
                            enclosingScope: refCtx.scope,
                            scopeImports: refCtx.importTable,
                            sitePosition: classRef.range.start,
                            isFromClassReference: true,
                            isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                        }
                    }
                }
            }

            if (isPositionWithinRange(position, classRef.range)) {
                // If cursor is on this file's own class name (non-packaged), normalize directly to classdef
                if (
                    classScope != null &&
                    classdefInfo != null &&
                    classdefInfo.declarationNameId.name === classRef.name &&
                    codeInfo.package.length === 0
                ) {
                    return buildClassTarget(codeInfo, classScope, 'usage', localLocations, localDeclarations)
                }

                const prefixComponents = sourceIndex != null
                    ? splitClassRefComponents(sourceIndex, classRef)
                    : [classRef]
                let selectedIdx = prefixComponents.findIndex(c => isPositionWithinRange(position, c.range))
                if (selectedIdx < 0) {
                    selectedIdx = prefixComponents.length - 1
                }
                const refCtx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
                return {
                    kind: 'external_usage',
                    expressionComponents: prefixComponents,
                    selectedComponentIndex: selectedIdx,
                    enclosingScope: refCtx.scope,
                    scopeImports: refCtx.importTable,
                    sitePosition: classRef.range.start,
                    isFromClassReference: true,
                    isAmbiguousSyntax: false
                }
            }
        }
    }

    // 5. Check functionOrUnboundReferences + Dot-Member Recovery (handles whitespace/multiline dots too)
    for (const refInfo of enclosingCtx.scope.functionOrUnboundReferences.values()) {
        for (const ref of refInfo.references) {
            const recovered = sourceIndex != null
                ? recoverDottedChainAt(sourceIndex, ref.components)
                : {
                        components: ref.components,
                        recoveredCount: 0,
                        isFunctionHandle: false,
                        hasChainedAccessAfterCallOrIndex: false,
                        hasDynamicMemberAccess: false,
                        parseAmbiguous: false
                    }

            const selectedIdx = recovered.components.findIndex(c => isPositionWithinRange(position, c.range))
            if (selectedIdx < 0) {
                continue
            }

            // Cursor on `import` keyword itself
            if (recovered.components.length === 1 && recovered.components[0].name === 'import') {
                return { kind: 'none' }
            }

            // Before nested exact-import / local-function / external-usage resolution, check
            // whether the leading identifier binds to an enclosing variable, parameter, global,
            // or persistent declaration (excluding `@fn` handles and `import` statement items).
            const leadingComp = recovered.components[0]
            if (
                leadingComp != null &&
                !recovered.isFunctionHandle &&
                !isRangeInImportStatement(enclosingCtx, leadingComp.range, sourceIndex) &&
                hasEnclosingVariableBinding(leadingComp.name, enclosingCtx, sourceIndex, inheritNestedImports)
            ) {
                if (selectedIdx === 0) {
                    if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                        const releaseAware = collectReleaseAwareVariableLocations(
                            leadingComp.name,
                            enclosingCtx.scope,
                            ownedScopes,
                            codeInfo,
                            sourceIndex,
                            inheritNestedImports
                        )
                        return classifyVariableTarget(
                            leadingComp.name,
                            enclosingCtx.scope,
                            sourceIndex,
                            releaseAware.locations,
                            releaseAware.declarations,
                            releaseAware.hasDescendantUnboundRef
                        )
                    }
                    return classifyVariableTarget(
                        leadingComp.name,
                        enclosingCtx.scope,
                        sourceIndex,
                        localLocations,
                        localDeclarations
                    )
                }
                if (enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
                    const syntheticVarOccurrence: Identifier = {
                        name: recovered.components.map(c => c.name).join('.'),
                        range: {
                            start: recovered.components[0].range.start,
                            end: recovered.components[recovered.components.length - 1].range.end
                        },
                        components: [...recovered.components]
                    }
                    const resolvedMember = resolveVarMemberInClass(
                        syntheticVarOccurrence,
                        selectedIdx,
                        enclosingCtx.scope,
                        codeInfo,
                        fileInfoIndex,
                        documentManager,
                        localLocations,
                        localDeclarations,
                        trackedView,
                        sourceIndex,
                        requestType
                    )
                    if (resolvedMember != null) {
                        return resolvedMember
                    }
                }
                return {
                    kind: 'unsupported',
                    symbolScope: 'file',
                    selectedDeclarationKind: 'usage',
                    reason: 'Cross-file references for untyped dotted member access are not supported because MATLAB receiver types are dynamic.',
                    localLocations,
                    localDeclarations
                }
            }

            // Bare single-component identifier: check local/nested function or method binding FIRST
            let ambiguousImportReason: string | undefined
            if (recovered.components.length === 1 && selectedIdx === 0) {
                const bareName = recovered.components[0].name
                const localBinding = findLocalFunctionOrMethodBinding(bareName, ref.firstArgIdName, enclosingCtx, codeInfo, inheritNestedImports)
                if (localBinding != null) {
                    if (localBinding.kind === 'ambiguous_import') {
                        ambiguousImportReason = localBinding.reason
                    } else if (localBinding.kind === 'function') {
                        const fnScope = localBinding.fnInfo.functionScopeInfo
                        if (localBinding.fnInfo.isPublic && fnScope != null) {
                            return buildPrimaryFunctionTarget(codeInfo, fnScope, 'usage', requestType, localLocations, localDeclarations)
                        }
                        const isNestedFn = fnScope != null && fnScope.parentScope instanceof MatlabFunctionScopeInfo
                        const unresolvedLocalCandidates = fnScope != null
                            ? collectAmbiguousLocalFunctionCandidates(bareName, fnScope.parentScope, ownedScopes, codeInfo, inheritNestedImports)
                            : []
                        const releaseAwareLocalLocations = fnScope != null
                            ? collectReleaseAwareLocalFunctionLocations(fnScope, bareName, ownedScopes, codeInfo, inheritNestedImports)
                            : localLocations
                        const releaseAwareLocalDecls = fnScope != null
                            ? [Location.create(codeInfo.uri, fnScope.declarationNameId.range)]
                            : localDeclarations
                        return {
                            kind: 'local_file',
                            symbolScope: 'file',
                            localSubtype: isNestedFn ? 'nested_function' : 'local_function',
                            selectedDeclarationKind: 'usage',
                            symbolName: bareName,
                            localLocations: releaseAwareLocalLocations,
                            localDeclarations: releaseAwareLocalDecls,
                            unresolvedLocalCandidates: unresolvedLocalCandidates.length > 0 ? unresolvedLocalCandidates : undefined
                        }
                    } else {
                        const activeImports = enclosingCtx.importTable.getActiveImportsAt(ref.range.start)
                        const allowTestMethod =
                            enclosingCtx.scope instanceof MatlabFunctionScopeInfo &&
                            classdefInfo != null &&
                            enclosingCtx.scope.parentScope === classdefInfo &&
                            !recovered.isFunctionHandle &&
                            !recovered.hasChainedAccessAfterCallOrIndex &&
                            !recovered.hasDynamicMemberAccess &&
                            !recovered.parseAmbiguous &&
                            !hasTrailingAtOperator(sourceIndex, recovered.components[0].range.end) &&
                            ref.firstArgIdName != null &&
                            isGuaranteedClassInstanceReceiver(enclosingCtx.scope, ref.firstArgIdName, sourceIndex, classdefInfo) &&
                            hasSingleWholeVarDefinition(enclosingCtx.scope, ref.firstArgIdName) &&
                            !hasDescendantNestedWriteToVar(enclosingCtx.scope, ref.firstArgIdName, sourceIndex) &&
                            !activeImports.isAmbiguous &&
                            activeImports.wildcardPrefixes.length === 0
                        return classifyMethodTarget(
                            localBinding.methodInfo,
                            localBinding.name,
                            codeInfo.associatedClassInfo,
                            fileInfoIndex,
                            documentManager,
                            localLocations,
                            localDeclarations,
                            'usage',
                            trackedView,
                            requestType,
                            allowTestMethod
                        )
                    }
                }
            }

            return {
                kind: 'external_usage',
                expressionComponents: recovered.components,
                selectedComponentIndex: selectedIdx,
                enclosingScope: enclosingCtx.scope,
                scopeImports: enclosingCtx.importTable,
                sitePosition: ref.range.start,
                isFromClassReference: false,
                isAmbiguousSyntax: recovered.hasChainedAccessAfterCallOrIndex ||
                    recovered.hasDynamicMemberAccess ||
                    recovered.parseAmbiguous ||
                    ambiguousImportReason != null,
                ambiguousImportReason
            }
        }
    }

    // 6. Anonymous function lambda parameter check (strictly target-specific)
    if (sourceIndex != null) {
        const lambdaHit = findAnonymousLambdaParamAtPosition(sourceIndex, position)
        if (lambdaHit != null) {
            return {
                kind: 'unsupported',
                symbolScope: 'file',
                selectedDeclarationKind: 'lambda_param',
                reason: `Anonymous function lambda parameter "${lambdaHit.paramName}" is not supported for reference search.`,
                localLocations: [],
                localDeclarations: []
            }
        }
    }

    return { kind: 'none' }
}

// ============================================================================
// External Usage Site -> Canonical TargetDescriptor Resolution
// ============================================================================

/**
 * Generates ordered source-faithful candidate expressions to resolve for a usage expression
 * considering active scope imports (exact imports -> matching wildcard imports -> direct).
 */
function buildImportExpandedExpressions (
    rawComponents: readonly string[],
    activeImports: ActiveImportsSnapshot
): string[] {
    const expressions: string[] = []
    const pushUnique = (expr: string): void => {
        if (!expressions.includes(expr)) {
            expressions.push(expr)
        }
    }

    const first = rawComponents[0]
    const rest = rawComponents.slice(1)
    const tailSuffix = rest.length > 0 ? `.${rest.join('.')}` : ''

    // 1. Exact import for first component (takes precedence in MATLAB and NEVER falls back
    //    to wildcard imports or unrelated on-path symbols if the exact target does not exist)
    const exactMatch = activeImports.exactByAlias.get(first)
    if (exactMatch != null) {
        pushUnique(`${exactMatch}${tailSuffix}`)
        return expressions
    }

    // 2. Wildcard imports in scope order (MATLAB DOES fall back from wildcard misses to direct)
    for (const prefix of activeImports.wildcardPrefixes) {
        pushUnique(`${prefix}.${rawComponents.join('.')}`)
    }

    // 3. Direct source-spelled expression
    pushUnique(rawComponents.join('.'))

    return expressions
}

async function ensureDefinitionIndexed (
    defUri: string,
    fileInfoIndex: FileInfoIndex,
    indexer: Indexer,
    trackedView?: TrackedFileInfoView
): Promise<Readonly<FileIndexEntry> | undefined> {
    const existing = fileInfoIndex.getEntry(defUri)
    if (existing?.status === 'ok' && existing.codeInfo != null) {
        return trackedView != null ? trackedView.getEntry(defUri) : existing
    }
    if (existing?.status === 'error' || existing?.status === 'skippedSizeLimit') {
        return trackedView != null ? trackedView.getEntry(defUri) : existing
    }
    if (typeof indexer.indexFileFromDisk === 'function') {
        await indexer.indexFileFromDisk(defUri)
    } else {
        await indexer.indexFile(defUri)
    }
    return trackedView != null ? trackedView.getEntry(defUri) : fileInfoIndex.getEntry(defUri)
}

function classifyMemberInDefinitionFile (
    defEntry: Readonly<FileIndexEntry>,
    memberName: string,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    localLocations: Location[],
    localDeclarations: Location[],
    trackedView?: TrackedFileInfoView
): TargetDescriptor | null {
    const defCodeInfo = defEntry.codeInfo
    if (defCodeInfo == null) {
        return null
    }
    const classInfo = defCodeInfo.globalScopeInfo.classScope ?? defCodeInfo.associatedClassInfo
    const classdefInfo = classInfo?.classdefInfo
    if (classInfo == null || classdefInfo == null) {
        return null
    }

    const method = classInfo.functionScopes.get(memberName)
    if (method != null) {
        return classifyMethodTarget(method, memberName, classInfo, fileInfoIndex, documentManager, localLocations, localDeclarations, 'usage', trackedView)
    }

    const prop = classInfo.properties.get(memberName)
    if (prop != null) {
        const classdefEntry = trackedView != null
            ? trackedView.getEntry(classdefInfo.parentScope.codeInfo.uri)
            : fileInfoIndex.getEntry(classdefInfo.parentScope.codeInfo.uri)
        return classifyPropertyTarget(prop, classdefInfo, classdefEntry, documentManager, localLocations, localDeclarations, 'usage', trackedView)
    }

    const enumMember = classInfo.enumerations.get(memberName)
    if (enumMember != null) {
        const declLoc = Location.create(classdefInfo.parentScope.codeInfo.uri, enumMember.range)
        return {
            kind: 'unsupported',
            symbolScope: 'class',
            selectedDeclarationKind: 'usage',
            reason: 'Cross-file references for class enumeration members are not supported.',
            localLocations: localLocations.length > 0 ? localLocations : [declLoc],
            localDeclarations: localDeclarations.length > 0 ? localDeclarations : [declLoc]
        }
    }

    return null
}

/** Resolve a bare name in its caller's private folder before consulting the
 * MATLAB path. Local bindings and active imports are handled by the caller. */
function indexedPrivateFunction (
    name: string, callerUri: string, deps: CrossFileReferencesDependencies
): { info: MatlabCodeInfo, fn: MatlabFunctionScopeInfo } | undefined {
    if (name.includes('.')) return undefined
    const caller = tryGetNormalizedFsPath(callerUri)
    if (caller == null) return undefined
    const uri = toCanonicalFileUri(path.join(path.dirname(caller), 'private', name + '.m'))
    const entry = deps.trackedView != null ? deps.trackedView.getEntry(uri) : deps.fileInfoIndex.getEntry(uri)
    const info = entry?.codeInfo
    const primary = info?.globalScopeInfo.functionScopes.get(name)
    if (entry?.status !== 'ok' || info == null || primary?.isPublic !== true || primary.isMethod ||
        primary.functionScopeInfo == null) return undefined
    return { info, fn: primary.functionScopeInfo }
}

async function resolveExternalUsageToTarget (
    probe: ExternalUsageProbe,
    sourceUri: string,
    deps: CrossFileReferencesDependencies
): Promise<TargetDescriptor> {
    const localRes = findLocalReferencesAndDefinitions(
        sourceUri,
        probe.expressionComponents[probe.selectedComponentIndex].range.start,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.trackedView
    )
    const localLocations = localRes.references
    const localDeclarations = localRes.definitions

    const selectedSlice = probe.expressionComponents
        .slice(0, probe.selectedComponentIndex + 1)
        .map(c => c.name)
    const selectedName = selectedSlice[selectedSlice.length - 1]
    if (probe.ambiguousImportReason != null) {
        return {
            kind: 'unsupported',
            symbolScope: 'file',
            selectedDeclarationKind: 'usage',
            reason: `Ambiguous import prevents static resolution of "${selectedSlice.join('.')}": ${probe.ambiguousImportReason}`,
            localLocations: [],
            localDeclarations: []
        }
    }
    const activeImports = probe.scopeImports.getActiveImportsAt(probe.sitePosition)
    const candidateExprs = buildImportExpandedExpressions(selectedSlice, activeImports)

    const tryResolveTargetExpr = async (expr: string): Promise<TargetDescriptor | 'not_found' | 'directory'> => {
        const helper = indexedPrivateFunction(expr, sourceUri, deps)
        if (helper != null) {
            return buildPrimaryFunctionTarget(helper.info, helper.fn, 'usage', deps.requestType, localLocations, localDeclarations)
        }
        const res = await resolveExpressionFileOnly(expr, sourceUri, '', deps.pathResolver)
        if (res.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${expr}": ${res.message}`)
        }
        if (res.status === 'directory') {
            return 'directory'
        }
        if (res.status === 'resolved') {
            const defEntry = await ensureDefinitionIndexed(res.uri, deps.fileInfoIndex, deps.indexer, deps.trackedView)
            const defCodeInfo = defEntry?.status === 'ok' ? defEntry.codeInfo : undefined
            if (defEntry == null || defCodeInfo == null) {
                const reason = defEntry?.status === 'skippedSizeLimit'
                    ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${res.uri}`
                    : (defEntry?.errorInfo ?? `Target declaration file "${res.uri}" could not be indexed.`)
                const wsConfig = await ConfigurationManager.getConfiguration()
                const isExternalOrIneligible = deps.workspaceIndexer.isUriEligibleForWorkspace != null &&
                    !deps.workspaceIndexer.isUriEligibleForWorkspace(res.uri, wsConfig)
                if (isExternalOrIneligible) {
                    return {
                        kind: 'unsupported',
                        symbolScope: 'workspace',
                        selectedDeclarationKind: 'usage',
                        reason: `Target declaration is outside the indexed workspace or excluded by workspace ignore rules (${reason}).`,
                        localLocations: [],
                        localDeclarations: []
                    }
                }
                throw new ResponseError(ErrorCodes.InternalError, reason)
            }

            // 1. Does the resolved file define a class whose name matches selectedName?
            const classScope = defCodeInfo.globalScopeInfo.classScope
            if (classScope?.classdefInfo?.declarationNameId.name === selectedName) {
                return buildClassTarget(defCodeInfo, classScope, 'usage', localLocations, localDeclarations)
            }

            // 2. Does the resolved file define a primary public function matching selectedName?
            const primaryFn = defCodeInfo.globalScopeInfo.functionScopes.get(selectedName)
            if (primaryFn?.isPublic === true && primaryFn.functionScopeInfo != null && !primaryFn.isMethod) {
                return buildPrimaryFunctionTarget(defCodeInfo, primaryFn.functionScopeInfo, 'usage', deps.requestType, localLocations, localDeclarations)
            }

            // 3. `resolveNameToPath('Calculator.power')` resolves to `Calculator.m` -> inspect member!
            const memberTarget = classifyMemberInDefinitionFile(
                defEntry,
                selectedName,
                deps.fileInfoIndex,
                deps.documentManager,
                localLocations,
                localDeclarations,
                deps.trackedView
            )
            if (memberTarget != null) {
                return memberTarget
            }

            return 'not_found'
        }

        // Fallback for `@ClassFolder` supplementary methods (`AtClass.helper` -> '' while `AtClass` -> `@AtClass/AtClass.m`)
        const lastDot = expr.lastIndexOf('.')
        if (lastDot > 0) {
            const classPrefix = expr.slice(0, lastDot)
            const memberName = expr.slice(lastDot + 1)
            const classRes = await resolveExpressionFileOnly(classPrefix, sourceUri, '', deps.pathResolver)
            if (classRes.status === 'error') {
                throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${classPrefix}": ${classRes.message}`)
            }
            if (classRes.status === 'resolved') {
                const defEntry = await ensureDefinitionIndexed(classRes.uri, deps.fileInfoIndex, deps.indexer, deps.trackedView)
                if (defEntry == null || defEntry.status !== 'ok' || defEntry.codeInfo == null) {
                    const reason = defEntry?.status === 'skippedSizeLimit'
                        ? `Target declaration file exceeds MATLAB.maxFileSizeForAnalysis: ${classRes.uri}`
                        : (defEntry?.errorInfo ?? `Target declaration file "${classRes.uri}" could not be indexed.`)
                    const wsConfig = await ConfigurationManager.getConfiguration()
                    const isExternalOrIneligible = deps.workspaceIndexer.isUriEligibleForWorkspace != null &&
                        !deps.workspaceIndexer.isUriEligibleForWorkspace(classRes.uri, wsConfig)
                    if (isExternalOrIneligible) {
                        return {
                            kind: 'unsupported',
                            symbolScope: 'workspace',
                            selectedDeclarationKind: 'usage',
                            reason: `Target declaration is outside the indexed workspace or excluded by workspace ignore rules (${reason}).`,
                            localLocations: [],
                            localDeclarations: []
                        }
                    }
                    throw new ResponseError(ErrorCodes.InternalError, reason)
                }
                const memberTarget = classifyMemberInDefinitionFile(
                    defEntry,
                    memberName,
                    deps.fileInfoIndex,
                    deps.documentManager,
                    localLocations,
                    localDeclarations,
                    deps.trackedView
                )
                if (memberTarget != null) {
                    return memberTarget
                }
            }
        }

        return 'not_found'
    }

    let sawDirectory = false
    for (const expr of candidateExprs) {
        const outcome = await tryResolveTargetExpr(expr)
        if (outcome === 'directory') {
            sawDirectory = true
            continue
        }
        if (outcome !== 'not_found') {
            return outcome
        }
    }

    // Check if cursor was on a package namespace segment (e.g. `aa` or `internal` in `aa.internal.validate`)
    if (sawDirectory || probe.selectedComponentIndex < probe.expressionComponents.length - 1) {
        const fullExpr = probe.expressionComponents.map(c => c.name).join('.')
        const fullCheck = await resolveExpressionFileOnly(fullExpr, sourceUri, '', deps.pathResolver)
        if (fullCheck.status === 'error') {
            throw new ResponseError(ErrorCodes.InternalError, `PathResolver failed while resolving "${fullExpr}": ${fullCheck.message}`)
        }
        if (sawDirectory || fullCheck.status === 'resolved') {
            return {
                kind: 'unsupported',
                symbolScope: 'workspace',
                selectedDeclarationKind: 'usage',
                reason: 'Cross-file references for package namespace segments are not supported; place cursor on a function, class, or static method.',
                localLocations,
                localDeclarations
            }
        }
    }

    return {
        kind: 'unsupported',
        symbolScope: 'file',
        selectedDeclarationKind: 'usage',
        reason: `Could not resolve symbol "${selectedSlice.join('.')}" to a declaration on the MATLAB path.`,
        localLocations,
        localDeclarations
    }
}

// ============================================================================
// Workspace & Private-Static Candidate Scanner
// ============================================================================

interface ScanResult {
    readonly occurrences: ReferenceOccurrenceCollector
    readonly unresolvedCandidates: UnresolvedCandidateInfo[]
    readonly extraFailedFiles: string[]
}

function isLocallyShadowedBareName (
    name: string,
    firstArgIdName: string | undefined,
    ctx: ScopedVisitContext,
    codeInfo: MatlabCodeInfo,
    targetDefKey: string,
    inheritNestedImports: boolean = true,
    sourceIndex: SourceIndex | null = null,
    isFunctionHandle: boolean = false
): boolean {
    const scopeHasVariableBinding = (fnScope: MatlabFunctionScopeInfo): boolean => (
        !isFunctionHandle && (
            fnScope.variables.has(name) ||
            fnScope.globals.has(name) ||
            fnScope.inputArgs.has(name) ||
            fnScope.outputArgs.has(name) ||
            (sourceIndex != null && parsePersistentDeclarations(sourceIndex, fnScope).has(name))
        )
    )

    // Top-level script: explicit imports (and own ambiguous imports, or pre-R2019b wildcards) beat script-local functions
    if (ctx.scope instanceof MatlabGlobalScopeInfo) {
        if (!isFunctionHandle && (ctx.scope.variables.has(name) || ctx.scope.globals.has(name))) {
            return true
        }
        if (
            ctx.importTable.getOwnExactByAlias().has(name) ||
            ctx.importTable.hasOwnAmbiguity ||
            (!inheritNestedImports && ctx.importTable.getScopeImports().wildcardPrefixes.length > 0)
        ) {
            return false
        }
        const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
        if (isCallableLocallyInFile(globalFn, codeInfo)) {
            const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
            if (!isTargetSelfPrimary) {
                return true
            }
        }
        return false
    }

    // 1. Walk innermost -> outermost function scopes:
    //    - Pre-R2019b (`!inheritNestedImports`): enclosing variables/parameters/globals/persistents
    //      ALWAYS shadow nested exact & wildcard imports (checked across all enclosing scopes first).
    //    - R2019b+: own-scope variable beats own exact import, while own exact import suppresses
    //      unshared outer variables, outer nested functions, and file-local functions.
    const scopeChain: MatlabFunctionScopeInfo[] = [...ctx.parentFunctionScopes, ctx.scope]
    const importChain: ScopeImportTable[] = [...ctx.parentImportTables, ctx.importTable]
    if (!inheritNestedImports) {
        for (const fnScope of scopeChain) {
            if (scopeHasVariableBinding(fnScope)) {
                return true
            }
        }
    }
    let firstArgDeclared = false
    let presumedClassInstance = false
    let hasInnerAmbiguousImport = false

    for (let i = scopeChain.length - 1; i >= 0; i--) {
        const fnScope = scopeChain[i]
        const fnImports = importChain[i]
        const importsApplyHere = inheritNestedImports || i === scopeChain.length - 1
        if (scopeHasVariableBinding(fnScope)) {
            return true
        }
        if (importsApplyHere && fnImports.getOwnExactByAlias().has(name)) {
            return false
        }
        if (!inheritNestedImports && i === scopeChain.length - 1 && fnImports.getScopeImports().wildcardPrefixes.length > 0) {
            return false
        }
        // Record same-scope ambiguity BEFORE checking direct nested functions so
        // `import(pkg)` or `import pkgA.foo` in the same scope as `function foo()` never
        // falsely claims definite local shadowing.
        if (importsApplyHere && fnImports.hasOwnAmbiguity) {
            hasInnerAmbiguousImport = true
        }
        if (fnScope.functionScopes.has(name)) {
            return !hasInnerAmbiguousImport
        }
        if (firstArgIdName != null && !firstArgDeclared) {
            const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
            if (
                getDirectPresumedClassInstanceName(fnScope) === firstArgIdName &&
                assocClassdef != null &&
                fnScope.parentScope === assocClassdef &&
                sourceIndex != null &&
                firstArgIdName !== 'varargin' &&
                (fnScope.functionInfo.isConstructor || hasSingleExplicitParameter(sourceIndex, fnScope, firstArgIdName)) &&
                hasSingleWholeVarDefinition(fnScope, firstArgIdName) &&
                !hasDescendantNestedWriteToVar(fnScope, firstArgIdName, sourceIndex) &&
                !hasScopeDynamicTaint(fnScope)
            ) {
                firstArgDeclared = true
                presumedClassInstance = true
            } else if (functionScopeHasShadowingDeclaration(fnScope, firstArgIdName, true)) {
                firstArgDeclared = true
            }
        }
    }

    if (hasInnerAmbiguousImport) {
        return false
    }

    // 2. Local helper function in globalScope shadows wildcard imports and external symbols
    //    (Note: packaged primary functions and @Class methods are NOT callable by bare name,
    //    and in target's OWN file, the primary public function is NOT shadowing itself!)
    const globalFn = codeInfo.globalScopeInfo.functionScopes.get(name)
    if (isCallableLocallyInFile(globalFn, codeInfo)) {
        const isTargetSelfPrimary = canonicalFileKey(codeInfo.uri) === targetDefKey && globalFn.isPublic && !globalFn.isMethod
        if (!isTargetSelfPrimary) {
            return true
        }
    }

    // 3. Function-syntax method call on presumed class instance shadows external functions
    if (presumedClassInstance) {
        const method = codeInfo.associatedClassInfo?.functionScopes.get(name)
        if (method != null && !method.isStaticMethod && !method.isConstructor) {
            return true
        }
    }

    return false
}

interface CandidateToVerify {
    readonly uri: string
    readonly range: Range
    readonly scopeKey: string
    readonly rawExpression: string
    readonly resolveExpressions: string[]
    readonly expectedTargetKey: string
    readonly directSameFileMatch: boolean
    readonly includeMatchWhenAmbiguous: boolean
    readonly ambiguousReason?: string
    readonly matchSource?: RecordedReferenceOccurrence['role']
}

/**
 * Checks whether an active wildcard import prefix could plausibly import `targetQualifiedName`
 * given `rawComponents`.
 */
function isWildcardPlausibleForTarget (
    wildcardPrefix: string,
    rawComponents: readonly string[],
    targetQualifiedName: string
): boolean {
    const expanded = `${wildcardPrefix}.${rawComponents.join('.')}`
    return expanded === targetQualifiedName
}

function isSuffixOfQualifiedName (components: readonly string[], targetQualifiedName: string): boolean {
    const joined = components.join('.')
    if (joined === targetQualifiedName) {
        return true
    }
    return targetQualifiedName.endsWith(`.${joined}`)
}

interface StaticMatchClassDescriptor {
    readonly canonicalClassDefKey: string
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
}

interface ExternalStaticMatchClassDescriptor {
    readonly className: string
    readonly packageName: string
    readonly qualifiedClassName: string
}

interface StaticInheritanceContext {
    readonly matchClasses: readonly StaticMatchClassDescriptor[]
    readonly externalMatchClasses: readonly ExternalStaticMatchClassDescriptor[]
    readonly inheritingSubclassKeys: ReadonlySet<string>
    readonly hierarchy: ClassHierarchyIndex | null
    readonly hierarchyIssues: readonly UnresolvedCandidateInfo[]
    /** True iff the target static method authoritatively declares zero outputs (`function m(...)`). */
    readonly targetHasZeroDeclaredOutputs: boolean
    readonly requiresInput: boolean
    /** True if the defining class or any inheriting subclass overrides `subsref`/`subsasgn`/`dotReference`/`dotAssign`. */
    readonly hasCustomIndexingOverload: boolean
}

export interface RunBindingSuppressionContext {
    /**
     * Map from `${canonicalFileKey}|${scopeKey}` -> list of `{ varName, afterPos }` injected by
     * resolved `run(...)` calls in that scope (suppressing false-positive workspace calls after `run`).
     */
    readonly scriptInjectedVarsAfterRunByScope: ReadonlyMap<string, ReadonlyArray<{ varName: string, afterPos: Position }>>
    /**
     * Map from script `canonicalFileKey` -> Set of variable names injected by callers of `run(script)`.
     */
    readonly callerInjectedVarsByScriptKey: ReadonlyMap<string, ReadonlySet<string>>
    /**
     * Map from `${canonicalFileKey}|${scopeKey}` -> positions after which an unresolved `run(...)` or
     * `eval*` call could have overwritten arbitrary local variables (invalidating typed receivers).
     */
    readonly unresolvedRunOrEvalAfterByScope: ReadonlyMap<string, readonly Position[]>
}

function isPositionAfter (pos: Position, threshold: Position): boolean {
    if (pos.line !== threshold.line) {
        return pos.line > threshold.line
    }
    return pos.character > threshold.character
}

function isPositionAtOrBefore (pos: Position, threshold: Position): boolean {
    if (pos.line !== threshold.line) {
        return pos.line < threshold.line
    }
    return pos.character <= threshold.character
}

function isSuppressedByRunInjection (
    fileKey: string,
    scopeKey: string,
    leadingName: string,
    sitePos: Position,
    suppression?: RunBindingSuppressionContext
): boolean {
    if (suppression == null) {
        return false
    }
    const afterRuns = suppression.scriptInjectedVarsAfterRunByScope.get(`${fileKey}|${scopeKey}`)
    if (afterRuns != null) {
        for (const item of afterRuns) {
            if (item.varName === leadingName && isPositionAfter(sitePos, item.afterPos)) {
                return true
            }
        }
    }
    if (scopeKey === 'global') {
        const callerVars = suppression.callerInjectedVarsByScriptKey.get(fileKey)
        if (callerVars?.has(leadingName) === true) {
            return true
        }
    }
    return false
}

function isVarTaintedByRunOrEvalAt (
    fileKey: string,
    scopeKey: string,
    varName: string,
    sitePos: Position,
    suppression?: RunBindingSuppressionContext
): boolean {
    if (suppression == null) {
        return false
    }
    if (isSuppressedByRunInjection(fileKey, scopeKey, varName, sitePos, suppression)) {
        return true
    }
    const unresolvedPositions = suppression.unresolvedRunOrEvalAfterByScope.get(`${fileKey}|${scopeKey}`)
    if (unresolvedPositions != null) {
        for (const pos of unresolvedPositions) {
            if (isPositionAfter(sitePos, pos)) {
                return true
            }
        }
    }
    return false
}

/**
 * Checks whether `pos` lies inside a MATLAB loop (`for`, `parfor`, `while`) within `scope`.
 * Conservatively returns `true` when `sourceIndex` is unavailable or lexical nesting is ambiguous.
 */
function isPositionInsideLoop (
    sourceIndex: SourceIndex | null,
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    pos: Position
): boolean {
    if (sourceIndex == null) {
        return true
    }
    const text = sourceIndex.text
    const startOffset = scope instanceof MatlabFunctionScopeInfo
        ? sourceIndex.positionToOffset(scope.range.start)
        : 0
    const targetOffset = sourceIndex.positionToOffset(pos)
    if (targetOffset <= startOffset) {
        return false
    }

    const blockStack: string[] = []
    let parenDepth = 0
    let bracketDepth = 0
    let braceDepth = 0
    let i = startOffset

    const isIdentChar = (ch: string | undefined): boolean => ch != null && /[A-Za-z0-9_]/.test(ch)

    while (i < targetOffset) {
        const ch = text[i]
        if (ch === '"') {
            i = Math.min(targetOffset, skipDoubleQuotedString(text, i))
            continue
        }
        if (ch === '\'' && !isTransposeQuote(text, i)) {
            i = Math.min(targetOffset, skipSingleQuotedCharVector(text, i))
            continue
        }
        if (ch === '%') {
            // Handle block comments `%{ ... %}` and line comments
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const lineEnd = text.indexOf('\n', i)
            const endIdx = lineEnd < 0 ? text.length : lineEnd
            if (text.slice(lineStart, endIdx).trim() === '%{') {
                let depth = 1
                i = endIdx + 1
                while (i < text.length && depth > 0) {
                    const nextNl = text.indexOf('\n', i)
                    const nlEnd = nextNl < 0 ? text.length : nextNl
                    const trimmedLine = text.slice(i, nlEnd).trim()
                    if (trimmedLine === '%{') {
                        depth += 1
                    } else if (trimmedLine === '%}') {
                        depth -= 1
                    }
                    i = nlEnd + 1
                }
            } else {
                i = endIdx + 1
            }
            continue
        }
        if (text.startsWith('...', i)) {
            const nl = text.indexOf('\n', i)
            i = nl < 0 ? text.length : nl + 1
            continue
        }
        if (ch === '(') {
            parenDepth += 1
            i += 1
            continue
        }
        if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1)
            i += 1
            continue
        }
        if (ch === '[') {
            bracketDepth += 1
            i += 1
            continue
        }
        if (ch === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1)
            i += 1
            continue
        }
        if (ch === '{') {
            braceDepth += 1
            i += 1
            continue
        }
        if (ch === '}') {
            braceDepth = Math.max(0, braceDepth - 1)
            i += 1
            continue
        }
        if (/[A-Za-z]/.test(ch) && !isIdentChar(text[i - 1])) {
            // Skip member names preceded by `.`
            let dotPos = i - 1
            while (dotPos >= startOffset && (text[dotPos] === ' ' || text[dotPos] === '\t')) {
                dotPos -= 1
            }
            const precededByDot = dotPos >= startOffset && text[dotPos] === '.'
            let endWord = i + 1
            while (endWord < text.length && isIdentChar(text[endWord])) {
                endWord += 1
            }
            const word = text.slice(i, endWord)
            if (!precededByDot && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                if (
                    word === 'for' ||
                    word === 'parfor' ||
                    word === 'while' ||
                    word === 'if' ||
                    word === 'switch' ||
                    word === 'try' ||
                    word === 'spmd' ||
                    word === 'function' ||
                    word === 'classdef' ||
                    word === 'properties' ||
                    word === 'methods' ||
                    word === 'events' ||
                    word === 'enumeration' ||
                    word === 'arguments'
                ) {
                    blockStack.push(word)
                } else if (word === 'end') {
                    if (blockStack.length > 0) {
                        blockStack.pop()
                    }
                }
            }
            i = endWord
            continue
        }
        i += 1
    }

    return blockStack.some(k => k === 'for' || k === 'parfor' || k === 'while')
}

export type ChainedReceiverInspection =
    | { readonly kind: 'no_match' }
    | {
        readonly kind: 'matched_member' | 'dynamic' | 'ambiguous'
        readonly endOffset: number
        readonly sawCallOrBrace: boolean
        readonly memberRange?: Range
    }

/**
 * Inspects chained indexing/call/member suffixes starting right after `afterOffset`
 * (e.g. `objs(1).baseStatic()`, `obj.(m)()`, `getObj().baseStatic()`).
 * - Recovers literal member accesses after `(...)` / `{...}` so unrelated accesses like
 *   `vSig(1).Version` do NOT falsely downgrade an unrelated static method.
 * - Flags any matching `.targetMemberName`, dynamic `.(...)`, or malformed chain.
 */
function inspectChainedOrDynamicReceiverAccess (
    sourceIndex: SourceIndex,
    afterOffset: number,
    targetMemberName: string
): ChainedReceiverInspection {
    const text = sourceIndex.text
    const len = text.length
    let i = afterOffset
    let sawCallOrBrace = false

    const skipWsAndCont = (pos: number): { offset: number, unterminated: boolean } => {
        const res = skipHorizontalWhitespaceAndContinuations(text, pos)
        return { offset: res.offset, unterminated: res.unterminatedContinuation }
    }

    const skipBalanced = (openPos: number): number => skipBalancedGroupForward(text, openPos)

    let sawDynamic = false
    let dynamicCount = 0
    let lastDynamicEndOffset = afterOffset
    let dynamicSawCallOrBrace = false

    for (let step = 0; step < 32; step++) {
        const ws = skipWsAndCont(i)
        if (ws.unterminated) {
            return { kind: 'ambiguous', endOffset: i, sawCallOrBrace }
        }
        const cur = ws.offset
        if (cur >= len) {
            if (sawDynamic) {
                return {
                    kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                    endOffset: lastDynamicEndOffset,
                    sawCallOrBrace: dynamicSawCallOrBrace
                }
            }
            return { kind: 'no_match' }
        }
        const ch = text[cur]

        if (ch === '(' || ch === '{') {
            if (ch === '{') {
                sawCallOrBrace = true
            }
            const afterDelim = skipBalanced(cur)
            if (afterDelim < 0) {
                return { kind: 'ambiguous', endOffset: Math.min(len, cur + 1), sawCallOrBrace: true }
            }
            i = afterDelim
            continue
        }

        if (ch === '\'') {
            // Postfix conjugate transpose (`objs(1)'.baseStatic()`): advance and keep scanning chain
            sawCallOrBrace = true
            i = cur + 1
            continue
        }

        if (ch === '.' && !text.startsWith('...', cur)) {
            const nextCh = text[cur + 1]
            if (nextCh === '\'') {
                // Postfix non-conjugate transpose (`objs(1).'.baseStatic()`): advance and keep scanning chain
                sawCallOrBrace = true
                i = cur + 2
                continue
            }
            // Element-wise operators `.*`, `./`, `.\\`, `.^` terminate the chain cleanly
            if (nextCh === '*' || nextCh === '/' || nextCh === '\\' || nextCh === '^') {
                if (sawDynamic) {
                    return {
                        kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                        endOffset: lastDynamicEndOffset,
                        sawCallOrBrace: dynamicSawCallOrBrace
                    }
                }
                return { kind: 'no_match' }
            }
            const afterDotWs = skipWsAndCont(cur + 1)
            if (afterDotWs.unterminated || afterDotWs.offset >= len) {
                return { kind: 'ambiguous', endOffset: Math.min(len, cur + 1), sawCallOrBrace }
            }
            if (text[afterDotWs.offset] === '(') {
                const afterDyn = skipBalanced(afterDotWs.offset)
                if (afterDyn < 0) {
                    return { kind: 'ambiguous', endOffset: Math.min(len, afterDotWs.offset + 1), sawCallOrBrace: true }
                }
                // Continue scanning the FULL suffix chain so a later literal `.targetMemberName`
                // (e.g. `s.(m).ping()`) or second dynamic `s.(m).(n)()` is NEVER silently dropped!
                sawDynamic = true
                dynamicCount += 1
                lastDynamicEndOffset = afterDyn
                dynamicSawCallOrBrace = sawCallOrBrace
                sawCallOrBrace = true
                i = afterDyn
                continue
            }
            if (/[A-Za-z]/.test(text[afterDotWs.offset])) {
                let endIdent = afterDotWs.offset + 1
                while (endIdent < len && /[A-Za-z0-9_]/.test(text[endIdent])) {
                    endIdent += 1
                }
                const memberName = text.slice(afterDotWs.offset, endIdent)
                if (memberName === targetMemberName) {
                    return {
                        kind: 'matched_member',
                        endOffset: endIdent,
                        sawCallOrBrace,
                        memberRange: sourceIndex.rangeFromOffsets(afterDotWs.offset, endIdent)
                    }
                }
                sawCallOrBrace = true
                i = endIdent
                continue
            }
            return { kind: 'ambiguous', endOffset: afterDotWs.offset, sawCallOrBrace }
        }

        if (sawDynamic) {
            return {
                kind: dynamicCount === 1 ? 'dynamic' : 'ambiguous',
                endOffset: lastDynamicEndOffset,
                sawCallOrBrace: dynamicSawCallOrBrace
            }
        }
        return { kind: 'no_match' }
    }

    // Fail closed when a receiver chain exceeds the bounded suffix depth cap
    return { kind: 'ambiguous', endOffset: i, sawCallOrBrace: true }
}

const CUSTOM_INDEXING_METHOD_NAMES: ReadonlySet<string> = new Set([
    'subsref',
    'subsasgn',
    'dotReference',
    'dotAssign'
])

const VALUE_PRODUCING_CONTROL_KEYWORDS: ReadonlySet<string> = new Set([
    'if',
    'elseif',
    'while',
    'switch',
    'case'
])

function skipForwardWsAndContinuations (text: string, startOffset: number): number {
    return skipHorizontalWhitespaceAndContinuations(text, startOffset).offset
}

function skipBalancedGroupForward (text: string, openPos: number): number {
    const len = text.length
    const openCh = text[openPos]
    const closeCh = openCh === '(' ? ')' : (openCh === '{' ? '}' : ']')
    let depth = 1
    let cur = openPos + 1
    while (cur < len && depth > 0) {
        const ch = text[cur]
        if (ch === '"') {
            cur += 1
            while (cur < len) {
                if (text[cur] === '"') {
                    if (text[cur + 1] === '"') {
                        cur += 2
                        continue
                    }
                    cur += 1
                    break
                }
                if (text[cur] === '\n') {
                    return -1
                }
                cur += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = cur > 0 ? text[cur - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                cur += 1
                while (cur < len) {
                    if (text[cur] === '\'') {
                        if (text[cur + 1] === '\'') {
                            cur += 2
                            continue
                        }
                        cur += 1
                        break
                    }
                    if (text[cur] === '\n') {
                        return -1
                    }
                    cur += 1
                }
                continue
            }
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', cur - 1) + 1
            const blockMarker = getBlockCommentMarkerOnLine(text, lineStart)
            if (blockMarker?.kind === 'open') {
                cur = skipBlockCommentFromLineStart(text, lineStart)
                continue
            }
            const nl = text.indexOf('\n', cur)
            cur = nl < 0 ? len : nl + 1
            continue
        }
        if (text.startsWith('...', cur)) {
            const skip = skipHorizontalWhitespaceAndContinuations(text, cur)
            if (skip.unterminatedContinuation || skip.offset <= cur) {
                return -1
            }
            cur = skip.offset
            continue
        }
        if (ch === openCh) {
            depth += 1
        } else if (ch === closeCh) {
            depth -= 1
        }
        cur += 1
    }
    return depth === 0 ? cur : -1
}

/**
 * Returns `true` iff `exprEndOffset` is an unconditional dynamic-field LHS assignment
 * (`obj.(expr) = rhs`, `obj.(expr)(...) = rhs`, or `obj.(expr){...} = rhs`), ignoring
 * spaces, tabs, `...` line continuations, and `%{ ... %}` block comments.
 *
 * Intentionally excludes `.prop = rhs` after `.(expr)` / `.(expr)()` because a
 * value-returning static method returning a handle object CAN be invoked via `Cls.(m)().prop = 1`.
 */
function isDirectDynamicLhsAssignment (sourceIndex: SourceIndex, exprEndOffset: number): boolean {
    const text = sourceIndex.text
    const len = text.length
    let cur = skipForwardWsAndContinuations(text, exprEndOffset)
    if (cur >= len) {
        return false
    }
    if (text[cur] === '=' && text[cur + 1] !== '=') {
        return true
    }
    let sawIndex = false
    for (let steps = 0; steps < 8 && cur < len; steps++) {
        const c = text[cur]
        if (c === '(' || c === '{') {
            const afterGroup = skipBalancedGroupForward(text, cur)
            if (afterGroup < 0) {
                return false
            }
            sawIndex = true
            cur = skipForwardWsAndContinuations(text, afterGroup)
            continue
        }
        break
    }
    return sawIndex && cur < len && text[cur] === '=' && text[cur + 1] !== '='
}

function lineEndsWithContinuation (lineText: string): boolean {
    let i = 0
    const len = lineText.length
    while (i < len) {
        const ch = lineText[i]
        if (ch === '%') {
            return false
        }
        if (lineText.startsWith('...', i)) {
            return true
        }
        if (ch === '"') {
            i += 1
            while (i < len) {
                if (lineText[i] === '"') {
                    if (lineText[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? lineText[i - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                i += 1
                while (i < len) {
                    if (lineText[i] === '\'') {
                        if (lineText[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                continue
            }
        }
        i += 1
    }
    return false
}

/**
 * Returns `true` iff the dynamic expression `[exprStartOffset, exprEndOffset]` is strictly in a
 * value-producing MATLAB context (where `nargout >= 1` is required by the MATLAB runtime, so a
 * zero-output static method unconditionally throws `MATLAB:TooManyOutputs`).
 *
 * Carefully preserves fail-closed (`false`) for standalone void calls (`v.(m)(...)`), inline
 * comma-separated statements (`if cond, v.(m); end`), and anonymous-function bodies
 * (`onCleanup(@() v.(m)())`).
 */
function isProvablyValueProducingExpression (
    sourceIndex: SourceIndex,
    exprStartOffset: number,
    exprEndOffset: number
): boolean {
    const text = sourceIndex.text
    const len = text.length

    // 1. Forward check: followed immediately by `.field`, `{...}` brace indexing, `:` colon,
    //    transpose `'`, binary value operator, or indexed LHS/chained access
    let forwardCur = skipForwardWsAndContinuations(text, exprEndOffset)
    if (forwardCur < len) {
        const nextCh = text[forwardCur]
        if ((nextCh === '.' && !text.startsWith('...', forwardCur)) || nextCh === '{' || nextCh === ':') {
            return true
        }
        if (
            nextCh === '\'' ||
            nextCh === '+' || nextCh === '-' || nextCh === '*' || nextCh === '/' || nextCh === '\\' || nextCh === '^' ||
            nextCh === '<' || nextCh === '>' || nextCh === '&' || nextCh === '|' ||
            text.startsWith('==', forwardCur) || text.startsWith('~=', forwardCur)
        ) {
            return true
        }
        // Check indexed LHS writes or chained access after indexing: `s.(k)(1) = val`, `s.(k)(1).prop`, `s.(k)(1):10`
        if (nextCh === '(') {
            let sawIndex = false
            for (let steps = 0; steps < 8 && forwardCur < len; steps++) {
                const c = text[forwardCur]
                if (c === '(' || c === '{') {
                    const afterGroup = skipBalancedGroupForward(text, forwardCur)
                    if (afterGroup < 0) {
                        break
                    }
                    sawIndex = true
                    forwardCur = skipForwardWsAndContinuations(text, afterGroup)
                    continue
                }
                break
            }
            if (sawIndex && forwardCur < len) {
                const afterIndexCh = text[forwardCur]
                if (
                    (afterIndexCh === '=' && text[forwardCur + 1] !== '=') ||
                    (afterIndexCh === '.' && !text.startsWith('...', forwardCur)) ||
                    afterIndexCh === ':' ||
                    afterIndexCh === '\'' ||
                    afterIndexCh === '+' || afterIndexCh === '-' || afterIndexCh === '*' || afterIndexCh === '/' ||
                    afterIndexCh === '\\' || afterIndexCh === '^' || afterIndexCh === '<' || afterIndexCh === '>' ||
                    afterIndexCh === '&' || afterIndexCh === '|' ||
                    text.startsWith('==', forwardCur) || text.startsWith('~=', forwardCur)
                ) {
                    return true
                }
            }
        }
    }

    // 2. Find start of the logical statement by walking back across `...` continuation lines
    //    (including blank lines, `%` comment lines, and balanced `%{ ... %}` block comments!)
    let startLine = sourceIndex.offsetToPosition(exprStartOffset).line
    while (startLine > 0) {
        let probeLine = startLine - 1
        let blockCommentDepth = 0
        while (probeLine > 0) {
            const pStart = sourceIndex.lineStartOffset(probeLine)
            const marker = getBlockCommentMarkerOnLine(text, pStart)
            if (marker?.kind === 'close') {
                blockCommentDepth += 1
                probeLine -= 1
                continue
            }
            if (marker?.kind === 'open') {
                if (blockCommentDepth > 0) {
                    blockCommentDepth -= 1
                }
                probeLine -= 1
                continue
            }
            if (blockCommentDepth > 0) {
                probeLine -= 1
                continue
            }
            const pTrimmed = sourceIndex.lineText(probeLine).trim()
            if (pTrimmed.length === 0 || pTrimmed.startsWith('%')) {
                probeLine -= 1
                continue
            }
            break
        }
        if (blockCommentDepth > 0) {
            break
        }
        if (!lineEndsWithContinuation(sourceIndex.lineText(probeLine))) {
            break
        }
        startLine = probeLine
    }

    // 3. Scan forward from logical statement start to `exprStartOffset` tracking delimiters & `@(...)` lambdas.
    //    Grouping parentheses `(...)` (not preceded by a callable/indexable token) propagate `hasActiveLambda`
    //    so `onCleanup(@() (obj.(m)()))` stays fail-closed!
    const openStack: Array<{ ch: '(' | '[' | '{', hasActiveLambda: boolean }> = []
    let topLevelHasActiveLambda = false
    let lastTokenIsValueOp = false
    let prevTokenCanStartCall = false
    let i = sourceIndex.lineStartOffset(startLine)

    while (i < exprStartOffset) {
        const ch = text[i]
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
            i += 1
            continue
        }
        if (ch === '%') {
            const lineStart = text.lastIndexOf('\n', i - 1) + 1
            const marker = getBlockCommentMarkerOnLine(text, lineStart)
            if (marker?.kind === 'open') {
                i = Math.min(skipBlockCommentFromLineStart(text, lineStart), exprStartOffset)
                continue
            }
            const nl = text.indexOf('\n', i)
            i = nl < 0 ? exprStartOffset : Math.min(nl + 1, exprStartOffset)
            continue
        }
        if (text.startsWith('...', i)) {
            const skip = skipHorizontalWhitespaceAndContinuations(text, i)
            i = skip.offset <= i ? exprStartOffset : Math.min(skip.offset, exprStartOffset)
            continue
        }
        if (ch === '"') {
            i += 1
            while (i < exprStartOffset) {
                if (text[i] === '"') {
                    if (text[i + 1] === '"') {
                        i += 2
                        continue
                    }
                    i += 1
                    break
                }
                i += 1
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            continue
        }
        if (ch === '\'') {
            const prev = i > 0 ? text[i - 1] : ''
            const isTranspose = /[A-Za-z0-9_)\]}."']/.test(prev)
            if (!isTranspose) {
                i += 1
                while (i < exprStartOffset) {
                    if (text[i] === '\'') {
                        if (text[i + 1] === '\'') {
                            i += 2
                            continue
                        }
                        i += 1
                        break
                    }
                    i += 1
                }
                lastTokenIsValueOp = false
                prevTokenCanStartCall = false
                continue
            }
            i += 1
            lastTokenIsValueOp = false
            prevTokenCanStartCall = true
            continue
        }
        if (ch === '@') {
            const afterAt = skipForwardWsAndContinuations(text, i + 1)
            if (afterAt < exprStartOffset && text[afterAt] === '(') {
                // Skip anonymous function parameter list `@(...)` and mark current frame as inside a lambda body
                let depth = 1
                let cur = afterAt + 1
                while (cur < exprStartOffset && depth > 0) {
                    if (text[cur] === '(') {
                        depth += 1
                    } else if (text[cur] === ')') {
                        depth -= 1
                    }
                    cur += 1
                }
                if (depth === 0) {
                    if (openStack.length > 0) {
                        openStack[openStack.length - 1].hasActiveLambda = true
                    } else {
                        topLevelHasActiveLambda = true
                    }
                    lastTokenIsValueOp = false
                    prevTokenCanStartCall = false
                    i = cur
                    continue
                }
            }
            i += 1
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            continue
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            const enclosingHasLambda = openStack.length > 0
                ? openStack[openStack.length - 1].hasActiveLambda
                : topLevelHasActiveLambda
            // Grouping parentheses `(...)` propagate enclosing lambda void context ONLY when not
            // already in a value-demanding operator context (e.g. `@() (1 + (obj.(m)()))` demands a value)
            const propagateLambda = ch === '(' && !prevTokenCanStartCall && !lastTokenIsValueOp && enclosingHasLambda
            openStack.push({ ch, hasActiveLambda: propagateLambda })
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        if (ch === ')' || ch === ']' || ch === '}') {
            if (openStack.length > 0) {
                openStack.pop()
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = true
            i += 1
            continue
        }
        if (ch === ',' || ch === ';') {
            if (openStack.length === 0) {
                topLevelHasActiveLambda = false
            } else {
                openStack[openStack.length - 1].hasActiveLambda = false
            }
            lastTokenIsValueOp = false
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        if (
            ch === '=' || ch === '~' || ch === '+' || ch === '-' || ch === '*' || ch === '/' ||
            ch === '\\' || ch === '^' || ch === '&' || ch === '|' || ch === '<' || ch === '>' || ch === ':'
        ) {
            lastTokenIsValueOp = true
            prevTokenCanStartCall = false
            i += 1
            continue
        }
        // Identifiers / numbers / keywords
        if (/[A-Za-z0-9_.]/.test(ch)) {
            const tokStart = i
            while (i < exprStartOffset && /[A-Za-z0-9_.]/.test(text[i])) {
                i += 1
            }
            const tok = text.slice(tokStart, i)
            if (VALUE_PRODUCING_CONTROL_KEYWORDS.has(tok)) {
                lastTokenIsValueOp = true
                prevTokenCanStartCall = false
            } else {
                lastTokenIsValueOp = false
                prevTokenCanStartCall = true
            }
            continue
        }
        prevTokenCanStartCall = false
        i += 1
    }

    if (openStack.length > 0) {
        return !openStack[openStack.length - 1].hasActiveLambda || lastTokenIsValueOp
    }
    return lastTokenIsValueOp
}

/** In a straight-line method a direct argument read before any assignment
 * requires a supplied input. A field access cannot supply that argument. */
function staticMethodRequiresInput (
    target: StaticMethodTargetDescriptor,
    index: FileInfoIndex,
    documents: TextDocuments<TextDocument>,
    view?: TrackedFileInfoView
): boolean {
    const entry = view != null ? view.getEntryByCanonicalKey(target.canonicalClassDefKey) : index.getEntryByCanonicalKey(target.canonicalClassDefKey)
    const fn = entry?.codeInfo?.globalScopeInfo.classScope?.functionScopes.get(target.memberName)?.functionScopeInfo
    if (entry?.status !== 'ok' || fn == null || fn.argumentsBlocks.length > 0 || fn.functionScopes.size > 0) return false
    const source = SourceIndex.forEntry(entry, documents, view)
    if (source == null) return false
    const code = entry.codeInfo
    const file = tryGetNormalizedFsPath(target.classDefUri)
    if (code == null || file == null) return false
    const ir = getCachedOrExtractFileFieldPathIR(code, source.text, file)
    const scope = ir.scopes.find(s => s.scope === fn)
    if (scope == null || ir.syntaxIssues.length > 0) return false
    for (const stmt of scope.statements) {
        if (stmt.kind !== 'assign' || stmt.lhs.kind !== 'var' || fn.inputArgs.has(stmt.lhs.name)) return false
        if (stmt.rhs.kind === 'literal') continue
        // Direct arguments are evaluated before the call. Lambda bodies
        // and conditional expressions do not supply this proof.
        return stmt.rhs.kind === 'call' && stmt.rhs.args.some(arg => arg.kind === 'var' &&
            arg.name !== 'varargin' && fn.inputArgs.has(arg.name))
    }
    return false
}

function hasZeroDeclaredOutputsForStaticTarget (
    target: StaticMethodTargetDescriptor,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    trackedView?: TrackedFileInfoView
): boolean {
    const classEntry = trackedView != null
        ? trackedView.getEntryByCanonicalKey(target.canonicalClassDefKey)
        : fileInfoIndex.getEntryByCanonicalKey(target.canonicalClassDefKey)
    const classInfo = classEntry?.status === 'ok' ? classEntry.codeInfo?.globalScopeInfo.classScope : undefined
    const methodInfo = classInfo?.functionScopes.get(target.memberName)
    const fnScope = methodInfo?.functionScopeInfo
    if (fnScope == null || fnScope.outputArgs.size > 0) {
        return false
    }
    let parent = fnScope.parentScope
    while ('parentScope' in parent) {
        parent = parent.parentScope
    }
    const defEntry = trackedView != null
        ? trackedView.getEntry(parent.codeInfo.uri)
        : fileInfoIndex.getEntry(parent.codeInfo.uri)
    const defSource = SourceIndex.forEntry(defEntry, documentManager, trackedView)
    if (defSource == null) {
        return false
    }
    const startOffset = defSource.positionToOffset(fnScope.range.start)
    const nameOffset = defSource.positionToOffset(fnScope.declarationNameId.range.start)
    if (startOffset < 0 || nameOffset <= startOffset || nameOffset > defSource.text.length) {
        return false
    }
    const headerPrefix = defSource.text.slice(startOffset, nameOffset)
    return /\bfunction\b/.test(headerPrefix) && !headerPrefix.includes('=')
}

function classHasCustomIndexingOverload (
    classKey: string,
    fileInfoIndex: FileInfoIndex,
    trackedView?: TrackedFileInfoView
): boolean {
    const entry = trackedView != null
        ? trackedView.getEntryByCanonicalKey(classKey)
        : fileInfoIndex.getEntryByCanonicalKey(classKey)
    if (entry?.status !== 'ok' || entry.codeInfo == null) {
        return true
    }
    const classInfo = entry.codeInfo.globalScopeInfo.classScope
    if (classInfo == null) {
        return true
    }
    for (const mName of CUSTOM_INDEXING_METHOD_NAMES) {
        if (classInfo.functionScopes.has(mName)) {
            return true
        }
    }
    const classDefFolder = deriveClassDefFolder(entry.codeInfo)
    if (classDefFolder != null) {
        const folder = prepareCanonicalFolderKey(classDefFolder)
        for (const otherEntry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
            if (classifyClassFolderRelation(otherEntry.uri, classDefFolder) !== 'direct_method') {
                continue
            }
            if (otherEntry.status !== 'ok') {
                return true
            }
            const fileBaseName = path.parse(FileNameUtils.getFilePathFromUri(otherEntry.uri)).name
            if (CUSTOM_INDEXING_METHOD_NAMES.has(fileBaseName)) {
                return true
            }
            const fnName = otherEntry.codeInfo?.globalScopeInfo.functionScopes.keys().next().value
            if (typeof fnName === 'string' && CUSTOM_INDEXING_METHOD_NAMES.has(fnName)) {
                return true
            }
        }
    }
    return false
}

function classOrAncestorsHaveCustomIndexingOverload (
    startNodeKey: string,
    hierarchy: ClassHierarchyIndex | null,
    fileInfoIndex: FileInfoIndex,
    trackedView?: TrackedFileInfoView
): boolean {
    if (hierarchy == null) {
        if (classHasCustomIndexingOverload(startNodeKey, fileInfoIndex, trackedView)) {
            return true
        }
        // Without a class hierarchy, fail closed if the class declares any superclass!
        const entry = trackedView != null
            ? trackedView.getEntryByCanonicalKey(startNodeKey)
            : fileInfoIndex.getEntryByCanonicalKey(startNodeKey)
        const baseClasses = entry?.status === 'ok' ? entry.codeInfo?.globalScopeInfo.classScope?.classdefInfo?.baseClasses : undefined
        return (baseClasses?.length ?? 0) > 0
    }
    const startNode = hierarchy.getNode(startNodeKey)
    if (startNode == null) {
        return true
    }
    const visited = new Set<string>([startNodeKey])
    const queue: string[] = [startNodeKey]

    while (queue.length > 0) {
        const curKey = queue.shift() as string
        const curNode = hierarchy.getNode(curKey)
        if (curNode == null) {
            return true
        }
        const parentEdges = hierarchy.getDirectParentEdges(curKey)
        if (curNode.kind === 'workspace') {
            if (classHasCustomIndexingOverload(curNode.canonicalKey, fileInfoIndex)) {
                return true
            }
            if (parentEdges.length < curNode.directBaseNames.length) {
                // At least one direct superclass failed to resolve -> fail closed.
                return true
            }
        } else {
            if (curNode.qualifiedName.startsWith('matlab.mixin.indexing.')) {
                return true
            }
            const meta = curNode.metadata
            if (meta == null) {
                return true
            }
            if (meta.methods.some(m => CUSTOM_INDEXING_METHOD_NAMES.has(m.name))) {
                return true
            }
            if (parentEdges.length < meta.directSuperclasses.length) {
                return true
            }
        }
        for (const edge of parentEdges) {
            if (!visited.has(edge.parentKey)) {
                visited.add(edge.parentKey)
                queue.push(edge.parentKey)
            }
        }
    }
    return false
}

function computeStaticInheritanceContext (
    target: StaticMethodTargetDescriptor,
    hierarchy: ClassHierarchyIndex | null,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    trackedView?: TrackedFileInfoView
): StaticInheritanceContext {
    const baseDesc: StaticMatchClassDescriptor = {
        canonicalClassDefKey: target.canonicalClassDefKey,
        className: target.className,
        packageName: target.packageName,
        qualifiedClassName: target.qualifiedClassName
    }
    const requiresInput = staticMethodRequiresInput(target, fileInfoIndex, documentManager, trackedView)
    const targetHasZeroDeclaredOutputs = hasZeroDeclaredOutputsForStaticTarget(target, fileInfoIndex, documentManager, trackedView)
    let hasCustomIndexingOverload = classOrAncestorsHaveCustomIndexingOverload(
        target.canonicalClassDefKey,
        hierarchy,
        fileInfoIndex,
        trackedView
    )

    if (target.kind === 'private_static_method' || hierarchy == null) {
        return {
            matchClasses: [baseDesc],
            externalMatchClasses: [],
            inheritingSubclassKeys: new Set(),
            hierarchy,
            hierarchyIssues: [],
            targetHasZeroDeclaredOutputs,
            requiresInput,
            hasCustomIndexingOverload
        }
    }

    const hierarchyIssues: UnresolvedCandidateInfo[] = []
    const baseDeclRange = target.declarations[0]?.range ?? Range.create(0, 0, 0, 0)
    const baseNode = hierarchy.getWorkspaceClass(target.canonicalClassDefKey)
    if (baseNode != null) {
        const baseMethod = baseNode.classInfo.functionScopes.get(target.memberName)
        if (baseMethod != null) {
            const baseAttrs = getWorkspaceMethodAttributes(baseNode, baseMethod)
            if (baseAttrs.accessLevel === 'unknown') {
                hierarchyIssues.push({
                    causeCode: 'inheritance',
                    uri: target.classDefUri,
                    range: baseDeclRange,
                    expression: `${target.qualifiedClassName}.${target.memberName}`,
                    reason: `Static method "${target.qualifiedClassName}.${target.memberName}" has undetermined Access attribute.`
                })
            }
        }
    }

    const subRes = hierarchy.getTransitiveSubclasses(target.canonicalClassDefKey)
    const reachableKeys = new Set<string>(subRes.subclasses.map(s => s.canonicalKey))
    if (subRes.cycles.length > 0) {
        hierarchyIssues.push({
            causeCode: 'inheritance',
            uri: target.classDefUri,
            range: baseDeclRange,
            expression: target.qualifiedClassName,
            reason: `Inheritance cycle detected involving "${target.qualifiedClassName}": ${subRes.cycles.map(c => c.classes.join(' -> ')).join('; ')}.`
        })
    }
    if (subRes.hasUnknownEdgeLegality) {
        for (const reason of subRes.unknownReasons) {
            hierarchyIssues.push({
                causeCode: 'inheritance',
                uri: target.classDefUri,
                range: baseDeclRange,
                expression: target.qualifiedClassName,
                reason
            })
        }
    }
    const dependentUnresolved = hierarchy.getDependentUnresolvedSuperclasses(target.canonicalClassDefKey, reachableKeys)
    for (const u of dependentUnresolved) {
        hierarchyIssues.push({
            causeCode: 'inheritance',
            uri: u.subclassUri,
            range: Range.create(0, 0, 0, 0),
            expression: u.superclassName,
            reason: `Unresolved superclass "${u.superclassName}" on "${u.subclassName}" (${u.cause}).`
        })
    }

    // Walk direct legal child edges from base across BOTH workspace and external descendants;
    // exclude subclasses redefining/shadowing memberName (and their descendants) while checking
    // ancestor-aware custom indexing overloads on every inheriting workspace and external descendant.
    const matchClasses: StaticMatchClassDescriptor[] = [baseDesc]
    const externalMatchClasses: ExternalStaticMatchClassDescriptor[] = []
    const inheritingSubclassKeys = new Set<string>()
    const visitedInheriting = new Set<string>([target.canonicalClassDefKey])
    const queue: string[] = [target.canonicalClassDefKey]

    while (queue.length > 0) {
        const curKey = queue.shift() as string
        const childEdges = hierarchy.getDirectChildEdges(curKey)
        for (const edge of childEdges) {
            if (edge.legality === 'illegal_sealed' || edge.legality === 'illegal_not_allowed') {
                continue
            }
            const childKey = edge.childKey
            if (visitedInheriting.has(childKey)) {
                continue
            }
            const rawChildNode = hierarchy.getNode(childKey)
            if (rawChildNode == null) {
                hasCustomIndexingOverload = true
                continue
            }

            if (rawChildNode.kind === 'external') {
                const extMeta = rawChildNode.metadata
                const lastDot = rawChildNode.qualifiedName.lastIndexOf('.')
                const extClassName = lastDot >= 0 ? rawChildNode.qualifiedName.slice(lastDot + 1) : rawChildNode.qualifiedName
                const extPkgName = lastDot >= 0 ? rawChildNode.qualifiedName.slice(0, lastDot) : ''
                if (extMeta == null) {
                    hasCustomIndexingOverload = true
                    externalMatchClasses.push({
                        className: extClassName,
                        packageName: extPkgName,
                        qualifiedClassName: rawChildNode.qualifiedName
                    })
                    visitedInheriting.add(childKey)
                    queue.push(childKey)
                    continue
                }
                const shadowsExternally =
                    extMeta.methods.some(m => m.name === target.memberName && m.definingClass === rawChildNode.qualifiedName) ||
                    extMeta.properties.some(p => p.name === target.memberName && p.definingClass === rawChildNode.qualifiedName)
                if (shadowsExternally) {
                    continue
                }
                externalMatchClasses.push({
                    className: extClassName,
                    packageName: extPkgName,
                    qualifiedClassName: rawChildNode.qualifiedName
                })
                visitedInheriting.add(childKey)
                if (!hasCustomIndexingOverload && classOrAncestorsHaveCustomIndexingOverload(childKey, hierarchy, fileInfoIndex)) {
                    hasCustomIndexingOverload = true
                }
                queue.push(childKey)
                continue
            }

            if (!reachableKeys.has(childKey)) {
                continue
            }
            const childNode = rawChildNode

            // Check whether childNode redefines or shadows target.memberName
            let shadowsMember = false
            const subMethod = childNode.classInfo.functionScopes.get(target.memberName)
            if (subMethod != null) {
                const subAttrs = getWorkspaceMethodAttributes(childNode, subMethod)
                if (subAttrs.isStrictlyPrivateAccess === 'unknown') {
                    hierarchyIssues.push({
                        causeCode: 'inheritance',
                        uri: childNode.defUri,
                        range: subMethod.functionScopeInfo?.declarationNameId.range ??
                            subMethod.prototypeDeclaration?.declarationNameId.range ??
                            Range.create(0, 0, 0, 0),
                        expression: `${childNode.qualifiedName}.${target.memberName}`,
                        reason: `Subclass "${childNode.qualifiedName}" redeclares "${target.memberName}" with undetermined Access attribute.`
                    })
                }
                shadowsMember = true
            } else if (
                childNode.classInfo.properties.has(target.memberName) ||
                childNode.events.some(e => e.name === target.memberName)
            ) {
                shadowsMember = true
            }

            if (shadowsMember) {
                continue
            }

            visitedInheriting.add(childKey)
            inheritingSubclassKeys.add(childKey)
            matchClasses.push({
                canonicalClassDefKey: childNode.canonicalKey,
                className: childNode.name,
                packageName: childNode.packageName,
                qualifiedClassName: childNode.qualifiedName
            })
            if (!hasCustomIndexingOverload && classOrAncestorsHaveCustomIndexingOverload(childNode.canonicalKey, hierarchy, fileInfoIndex)) {
                hasCustomIndexingOverload = true
            }
            queue.push(childKey)
        }
    }

    return {
        matchClasses,
        externalMatchClasses,
        inheritingSubclassKeys,
        hierarchy,
        hierarchyIssues,
        targetHasZeroDeclaredOutputs,
        requiresInput,
        hasCustomIndexingOverload
    }
}

async function collectCandidatesForFile (
    file: PreparedFile,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    runSuppression: RunBindingSuppressionContext,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    externalStaticMatchClasses: readonly ExternalStaticMatchClassDescriptor[],
    staticInheritance?: StaticInheritanceContext,
    receiverResolutionDeps?: ClassNameResolutionDeps
): Promise<{ candidates: CandidateToVerify[], unresolved: UnresolvedCandidateInfo[] }> {
    const candidates: CandidateToVerify[] = []
    const unresolved: UnresolvedCandidateInfo[] = []
    const codeInfo = file.codeInfo
    const sourceIndex = file.sourceIndex
    const ownedScopes = file.ownedScopes
    const fileKey = file.key
    const inheritNestedImports = file.inheritNestedImports

    const targetExpectedKey = isStaticMethodTarget(target)
        ? target.canonicalClassDefKey
        : target.canonicalDefKey

    const targetPackage = target.packageName
    const targetQualifiedClassOrFunc = isStaticMethodTarget(target)
        ? target.qualifiedClassName
        : target.qualifiedName

    /**
     * Evaluates a dotted reference `prefixComponents` against `expectedQualifiedName`
     * considering direct matching, active scope imports, and scope import ambiguity.
     */
    const matchesExternalSubclassPrefix = (
        prefixNames: readonly string[],
        ctx: ScopedVisitContext,
        sitePosition: Position,
        extDesc: ExternalStaticMatchClassDescriptor
    ): boolean => {
        if (prefixNames.length === 0 || prefixNames[prefixNames.length - 1] !== extDesc.className) {
            return false
        }
        const activeImports = ctx.importTable.getActiveImportsAt(sitePosition)
        const expanded = buildImportExpandedExpressions(prefixNames, activeImports)
        if (expanded.includes(extDesc.qualifiedClassName)) {
            return true
        }
        return activeImports.isAmbiguous && isSuffixOfQualifiedName(prefixNames, extDesc.qualifiedClassName)
    }

    const evaluateQualifiedPrefixFor = (
        prefixComponents: readonly NamedRange[],
        matchRange: Range,
        ctx: ScopedVisitContext,
        sitePos: Position,
        expectedQualifiedName: string,
        expectedTargetKey: string,
        isSameFileClassSelf: boolean,
        isSameFilePrimaryFuncSelf: boolean,
        extraAmbiguousReason?: string,
        includeMatchWhenAmbiguous = true
    ): void => {
        const names = prefixComponents.map(c => c.name)
        const rawExpr = names.join('.')
        const activeImports = ctx.importTable.getActiveImportsAt(sitePos)

        // Direct same-file recursion or non-packaged class self-reference
        if (isSameFilePrimaryFuncSelf || isSameFileClassSelf) {
            candidates.push({
                uri: codeInfo.uri,
                range: matchRange,
                scopeKey: ctx.scopeKey,
                rawExpression: rawExpr,
                resolveExpressions: [rawExpr],
                expectedTargetKey,
                directSameFileMatch: true,
                includeMatchWhenAmbiguous,
                ambiguousReason: extraAmbiguousReason
            })
            return
        }

        const resolveExprs: string[] = []
        let structurallyPlausible = false
        const exactImp = activeImports.exactByAlias.get(names[0])

        if (exactImp != null) {
            // An exact import for `names[0]` shadows both wildcards and direct/on-path names
            // in MATLAB (failed exact imports never fall back to unrelated on-path symbols).
            const suffix = names.length > 1 ? `.${names.slice(1).join('.')}` : ''
            const expanded = `${exactImp}${suffix}`
            if (expanded === expectedQualifiedName) {
                structurallyPlausible = true
                resolveExprs.push(expanded)
            } else if (
                activeImports.isAmbiguous &&
                (rawExpr === expectedQualifiedName || isSuffixOfQualifiedName(names, expectedQualifiedName))
            ) {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        } else if (rawExpr === expectedQualifiedName) {
            // 1. Exact qualified match (including top-level single-component when targetPackage === '')
            structurallyPlausible = true
            // Note: an active wildcard import may shadow an unqualified top-level name,
            // while a missing wildcard falls back to the direct expression.
            for (const wc of activeImports.wildcardPrefixes) {
                const wcExpr = `${wc}.${rawExpr}`
                if (!resolveExprs.includes(wcExpr)) {
                    resolveExprs.push(wcExpr)
                }
            }
            if (!resolveExprs.includes(rawExpr)) {
                resolveExprs.push(rawExpr)
            }
        } else if (isSuffixOfQualifiedName(names, expectedQualifiedName)) {
            // 2. Shorter suffix (e.g. bare `fn` or `internal.validate`) — ONLY plausible via imports!
            //    (MATLAB does NOT permit unqualified same-package calls without `import`.)
            for (const wc of activeImports.wildcardPrefixes) {
                if (isWildcardPlausibleForTarget(wc, names, expectedQualifiedName)) {
                    structurallyPlausible = true
                    const expanded = `${wc}.${rawExpr}`
                    if (!resolveExprs.includes(expanded)) {
                        resolveExprs.push(expanded)
                    }
                }
            }

            if (!structurallyPlausible && activeImports.isAmbiguous) {
                // Conservative import gate: conditional/functional/nested import in scope
                // could have imported this suffix -> record unresolved candidate (downgrade to partial)!
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: codeInfo.uri,
                    range: matchRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
                return
            }
        }

        if (!structurallyPlausible) {
            return
        }

        const combinedAmbiguity = extraAmbiguousReason ??
            (activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined)

        candidates.push({
            uri: codeInfo.uri,
            range: matchRange,
            scopeKey: ctx.scopeKey,
            rawExpression: rawExpr,
            resolveExpressions: resolveExprs,
            expectedTargetKey,
            directSameFileMatch: false,
            includeMatchWhenAmbiguous,
            ambiguousReason: combinedAmbiguity
        })
    }

    const evaluateClassOrFuncPrefix = (
        prefixComponents: readonly NamedRange[],
        matchRange: Range,
        ctx: ScopedVisitContext,
        sitePos: Position,
        isSameFileClassSelf: boolean,
        isSameFilePrimaryFuncSelf: boolean,
        extraAmbiguousReason?: string,
        includeMatchWhenAmbiguous = true
    ): void => {
        evaluateQualifiedPrefixFor(
            prefixComponents,
            matchRange,
            ctx,
            sitePos,
            targetQualifiedClassOrFunc,
            targetExpectedKey,
            isSameFileClassSelf,
            isSameFilePrimaryFuncSelf,
            extraAmbiguousReason,
            includeMatchWhenAmbiguous
        )
    }

    const isSameClassAggregate = belongsToClass(file, targetExpectedKey)

    // ------------------------------------------------------------------------
    // Pass 1: Scan `codeInfo.classReferences` + Dot-Member Recovery
    // ------------------------------------------------------------------------
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const ctx = findEnclosingScopeContext(ownedScopes, classRef.range.start)
            const prefixComponents = sourceIndex != null
                ? splitClassRefComponents(sourceIndex, classRef)
                : [classRef]
            const lastPrefixComp = prefixComponents[prefixComponents.length - 1]
            const recovered = sourceIndex != null
                ? recoverClassRefMember(sourceIndex, classRef)
                : {
                        classRef,
                        trailingComponents: [],
                        isFunctionHandle: false,
                        hasChainedAccessAfterCallOrIndex: false,
                        hasDynamicMemberAccess: false,
                        parseAmbiguous: false
                    }

            if (target.kind === 'class') {
                const isSameFileClassSelf =
                    isSameClassAggregate &&
                    targetPackage.length === 0 &&
                    prefixComponents.length === 1 &&
                    lastPrefixComp.name === target.name
                if (lastPrefixComp.name === target.name) {
                    evaluateClassOrFuncPrefix(
                        prefixComponents,
                        lastPrefixComp.range,
                        ctx,
                        classRef.range.start,
                        isSameFileClassSelf,
                        false
                    )
                }
            } else if (isStaticMethodTarget(target)) {
                for (const clsDesc of staticMatchClasses) {
                    if (lastPrefixComp.name !== clsDesc.className) {
                        continue
                    }
                    const isSelfForCls =
                        belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                        clsDesc.packageName.length === 0 &&
                        prefixComponents.length === 1

                    if (recovered.trailingComponents.length >= 1) {
                        const memberComp = recovered.trailingComponents[0]
                        if (memberComp.name === target.memberName) {
                            const ambiguousReason = (
                                recovered.trailingComponents.length > 1 ||
                                recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                            )
                                ? `Chained or ambiguous member access after "${classRef.name}.${memberComp.name}".`
                                : undefined

                            evaluateQualifiedPrefixFor(
                                prefixComponents,
                                memberComp.range,
                                ctx,
                                classRef.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                ambiguousReason,
                                true
                            )
                        }
                    } else if (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous) {
                        evaluateQualifiedPrefixFor(
                            prefixComponents,
                            classRef.range,
                            ctx,
                            classRef.range.start,
                            clsDesc.qualifiedClassName,
                            clsDesc.canonicalClassDefKey,
                            isSelfForCls,
                            false,
                            `Dynamic or unparseable member access on "${classRef.name}".`,
                            false
                        )
                    }
                }
                for (const extDesc of externalStaticMatchClasses) {
                    const prefixNames = prefixComponents.map(c => c.name)
                    if (!matchesExternalSubclassPrefix(prefixNames, ctx, classRef.range.start, extDesc)) {
                        continue
                    }
                    if (
                        (recovered.trailingComponents.length >= 1 && recovered.trailingComponents[0].name === target.memberName) ||
                        recovered.hasDynamicMemberAccess ||
                        recovered.parseAmbiguous
                    ) {
                        unresolved.push({
                            causeCode: 'inheritance',
                            uri: codeInfo.uri,
                            range: recovered.trailingComponents[0]?.range ?? classRef.range,
                            expression: `${classRef.name}.${recovered.trailingComponents[0]?.name ?? target.memberName}`,
                            reason: `Inherited static method call through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                        })
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 2: Scan every owned scope's `functionOrUnboundReferences` + Recovery
    // ------------------------------------------------------------------------
    for (const ctx of ownedScopes) {
        for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
            for (const ref of refInfo.references) {
                const recovered = sourceIndex != null
                    ? recoverDottedChainAt(sourceIndex, ref.components)
                    : {
                            components: ref.components,
                            recoveredCount: 0,
                            isFunctionHandle: false,
                            hasChainedAccessAfterCallOrIndex: false,
                            hasDynamicMemberAccess: false,
                            parseAmbiguous: false
                        }

                const comps = recovered.components
                if (comps.length === 0) {
                    continue
                }
                if (comps.length === 1 && comps[0].name === 'import') {
                    continue
                }
                // Suppress false-positive workspace attribution when a resolved `run(...)` script
                // injected a variable shadowing this leading identifier after the `run` site (or caller -> script).
                if (isSuppressedByRunInjection(fileKey, ctx.scopeKey, comps[0].name, ref.range.start, runSuppression)) {
                    continue
                }

                if (target.kind === 'public_function') {
                    // Check if any component matches `target.name` at the terminal position
                    const lastIdx = comps.length - 1
                    if (comps[lastIdx].name !== target.name) {
                        continue
                    }

                    if (comps.length === 1) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey, inheritNestedImports, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const isSameFileSelf = fileKey === target.canonicalDefKey
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[0].range,
                            ctx,
                            ref.range.start,
                            false,
                            isSameFileSelf,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps[0].name}".` : undefined,
                            true
                        )
                    } else {
                        evaluateClassOrFuncPrefix(
                            comps,
                            comps[lastIdx].range,
                            ctx,
                            ref.range.start,
                            false,
                            false,
                            recovered.parseAmbiguous ? `Ambiguous continuation after "${comps.map(c => c.name).join('.')}".` : undefined,
                            true
                        )
                    }
                } else if (target.kind === 'class') {
                    // Match ANY prefix `comps[0..k]` where `comps[k].name === target.name`
                    // (e.g. `Calculator()`, `Calculator.power()`, `aa.internal.validate.finiteRealScalar()`)
                    for (let k = 0; k < comps.length; k++) {
                        if (comps[k].name !== target.name) {
                            continue
                        }
                        if (k === 0 && comps.length === 1 && isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalDefKey, inheritNestedImports, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const prefix = comps.slice(0, k + 1)
                        const isSameFileClassSelf =
                            isSameClassAggregate &&
                            targetPackage.length === 0 &&
                            k === 0
                        evaluateClassOrFuncPrefix(
                            prefix,
                            comps[k].range,
                            ctx,
                            ref.range.start,
                            isSameFileClassSelf,
                            false
                        )
                    }
                } else {
                    // Target is `static_method` or `private_static_method` (including inherited subclasses!)
                    // Case A: Class-qualified call `...ClassName.memberName` (or `...SubClass.memberName`)
                    let matchedQualified = false
                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== target.memberName) {
                            continue
                        }
                        for (const clsDesc of staticMatchClasses) {
                            if (comps[k - 1].name !== clsDesc.className) {
                                continue
                            }
                            matchedQualified = true
                            const classPrefix = comps.slice(0, k)
                            const isSelfForCls =
                                belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                                clsDesc.packageName.length === 0 &&
                                classPrefix.length === 1

                            const ambiguousReason = (
                                k < comps.length - 1 ||
                                recovered.hasChainedAccessAfterCallOrIndex ||
                                recovered.hasDynamicMemberAccess ||
                                recovered.parseAmbiguous
                            )
                                ? `Chained or ambiguous member access after "${comps.slice(0, k + 1).map(c => c.name).join('.')}".`
                                : undefined

                            evaluateQualifiedPrefixFor(
                                classPrefix,
                                comps[k].range,
                                ctx,
                                ref.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                ambiguousReason,
                                true
                            )
                        }
                        const extPrefixNames = comps.slice(0, k).map(c => c.name)
                        for (const extDesc of externalStaticMatchClasses) {
                            if (!matchesExternalSubclassPrefix(extPrefixNames, ctx, ref.range.start, extDesc)) {
                                continue
                            }
                            matchedQualified = true
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: comps[k].range,
                                expression: comps.slice(0, k + 1).map(c => c.name).join('.'),
                                reason: `Inherited static method call through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }

                    // Case B: Dynamic or malformed member access directly on target class or inheriting subclass
                    if (!matchedQualified && (recovered.hasDynamicMemberAccess || recovered.parseAmbiguous)) {
                        const lastComp = comps[comps.length - 1]
                        for (const clsDesc of staticMatchClasses) {
                            if (lastComp.name !== clsDesc.className) {
                                continue
                            }
                            const isSelfForCls =
                                belongsToClass(file, clsDesc.canonicalClassDefKey) &&
                                clsDesc.packageName.length === 0 &&
                                comps.length === 1
                            evaluateQualifiedPrefixFor(
                                comps,
                                lastComp.range,
                                ctx,
                                ref.range.start,
                                clsDesc.qualifiedClassName,
                                clsDesc.canonicalClassDefKey,
                                isSelfForCls,
                                false,
                                `Dynamic or unparseable member access on "${comps.map(c => c.name).join('.')}".`,
                                false
                            )
                        }
                        const extDynPrefixNames = comps.map(c => c.name)
                        for (const extDesc of externalStaticMatchClasses) {
                            if (!matchesExternalSubclassPrefix(extDynPrefixNames, ctx, ref.range.start, extDesc)) {
                                continue
                            }
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: lastComp.range,
                                expression: comps.map(c => c.name).join('.'),
                                reason: `Dynamic or unparseable static access through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }

                    // Case C: Bare imported static method call (`import pkg.Class.member` / `import pkg.Sub.member` / wildcard)
                    if (!matchedQualified && comps.length === 1 && comps[0].name === target.memberName) {
                        if (isLocallyShadowedBareName(comps[0].name, ref.firstArgIdName, ctx, codeInfo, target.canonicalClassDefKey, inheritNestedImports, sourceIndex, recovered.isFunctionHandle)) {
                            continue
                        }
                        const activeImports = ctx.importTable.getActiveImportsAt(ref.range.start)
                        const exactImp = activeImports.exactByAlias.get(target.memberName)
                        let matchedAnyClass = false
                        for (const clsDesc of staticMatchClasses) {
                            const fullStaticQualified = `${clsDesc.qualifiedClassName}.${target.memberName}`
                            const exactMatches = exactImp === fullStaticQualified
                            const wildcardMatches = exactImp == null && activeImports.wildcardPrefixes.includes(clsDesc.qualifiedClassName)
                            if (exactMatches || wildcardMatches) {
                                matchedAnyClass = true
                                candidates.push({
                                    uri: codeInfo.uri,
                                    range: comps[0].range,
                                    scopeKey: ctx.scopeKey,
                                    rawExpression: clsDesc.qualifiedClassName,
                                    resolveExpressions: [clsDesc.qualifiedClassName],
                                    expectedTargetKey: clsDesc.canonicalClassDefKey,
                                    directSameFileMatch: false,
                                    includeMatchWhenAmbiguous: true,
                                    ambiguousReason: activeImports.isAmbiguous
                                        ? activeImports.ambiguityReasons.join(' ')
                                        : (recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous
                                                ? `Ambiguous access after imported static method "${target.memberName}".`
                                                : undefined)
                                })
                            }
                        }
                        for (const extDesc of externalStaticMatchClasses) {
                            const fullExtStatic = `${extDesc.qualifiedClassName}.${target.memberName}`
                            if (exactImp === fullExtStatic || (exactImp == null && activeImports.wildcardPrefixes.includes(extDesc.qualifiedClassName))) {
                                matchedAnyClass = true
                                unresolved.push({
                                    causeCode: 'inheritance',
                                    uri: codeInfo.uri,
                                    range: comps[0].range,
                                    expression: comps[0].name,
                                    reason: `Imported inherited static method call via external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                                })
                            }
                        }
                        if (!matchedAnyClass && activeImports.isAmbiguous) {
                            unresolved.push({
                                causeCode: 'ambiguous_reference',
                                uri: codeInfo.uri,
                                range: comps[0].range,
                                expression: comps[0].name,
                                reason: activeImports.ambiguityReasons.join(' ')
                            })
                        }
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 3: Physical `import` Statements (deduplicated by uri+statementId+range)
    // ------------------------------------------------------------------------
    const seenPhysicalImportKeys = new Set<string>()
    const seenAmbiguousImportPos = new Set<string>()
    for (const ctx of ownedScopes) {
        // Non-literal/malformed/conditional `import` AND `clear import` in any function or script
        // violate MATLAB's static import model -> unconditionally partial for workspace targets.
        if (target.kind !== 'private_static_method') {
            for (const ev of ctx.importTable.events) {
                if (
                    ev.kind === 'ambiguous' &&
                    ev.isInherited !== true
                ) {
                    const posKey = `${ev.position.line}:${ev.position.character}:${ev.reason}`
                    if (file.verifiedClears.has(posKey)) continue
                    if (!seenAmbiguousImportPos.has(posKey)) {
                        seenAmbiguousImportPos.add(posKey)
                        unresolved.push({
                            causeCode: ev.specialForm === 'conditional_import' ? 'conditional_import' : 'ambiguous_reference',
                            uri: codeInfo.uri,
                            range: Range.create(ev.position, ev.position),
                            expression: ev.expression ?? (ev.specialForm === 'clear_import' ? 'clear import' : 'import'),
                            reason: ev.reason
                        })
                    }
                }
            }
        }

        const scopeImportSnapshot = ctx.importTable.getScopeImports()
        const scopeImportAmbiguity = scopeImportSnapshot.isAmbiguous
            ? scopeImportSnapshot.ambiguityReasons.join(' ')
            : undefined

        for (const item of ctx.importTable.getPhysicalImportItems()) {
            if (item.isInherited) {
                continue
            }
            const pushImportCandidate = (
                compRange: Range,
                resolveExpr: string,
                expectedKey: string,
                isDirectSelf: boolean
            ): void => {
                const dedupKey = `${fileKey}|${item.statementId}|${compRange.start.line}:${compRange.start.character}-${compRange.end.line}:${compRange.end.character}`
                if (seenPhysicalImportKeys.has(dedupKey)) {
                    return
                }
                seenPhysicalImportKeys.add(dedupKey)
                candidates.push({
                    uri: codeInfo.uri,
                    range: compRange,
                    scopeKey: ctx.scopeKey,
                    rawExpression: resolveExpr,
                    resolveExpressions: [resolveExpr],
                    expectedTargetKey: expectedKey,
                    directSameFileMatch: isDirectSelf,
                    includeMatchWhenAmbiguous: true,
                    ambiguousReason: scopeImportAmbiguity,
                    matchSource: 'import'
                })
            }

            if (target.kind === 'public_function') {
                if (item.kind === 'exact' && item.qualifiedName === target.qualifiedName && item.components.length > 0) {
                    const terminalComp = item.components[item.components.length - 1]
                    pushImportCandidate(terminalComp.range, target.qualifiedName, target.canonicalDefKey, false)
                }
            } else if (target.kind === 'class') {
                const classPartsLen = target.qualifiedName.split('.').length
                if (item.kind === 'exact') {
                    if (item.qualifiedName === target.qualifiedName && item.components.length >= classPartsLen) {
                        const clsComp = item.components[classPartsLen - 1]
                        pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                    } else if (
                        item.qualifiedName.startsWith(`${target.qualifiedName}.`) &&
                        item.components.length >= classPartsLen
                    ) {
                        const clsComp = item.components[classPartsLen - 1]
                        pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                    }
                } else if (item.kind === 'wildcard' && item.prefix === target.qualifiedName && item.components.length >= classPartsLen) {
                    const clsComp = item.components[classPartsLen - 1]
                    pushImportCandidate(clsComp.range, target.qualifiedName, target.canonicalDefKey, false)
                }
            } else {
                // `static_method` or `private_static_method` (including inherited subclasses)
                if (item.kind === 'exact' && item.components.length > 0) {
                    for (const clsDesc of staticMatchClasses) {
                        if (item.qualifiedName === `${clsDesc.qualifiedClassName}.${target.memberName}`) {
                            const memberComp = item.components[item.components.length - 1]
                            const isSelfForCls = belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0
                            pushImportCandidate(memberComp.range, clsDesc.qualifiedClassName, clsDesc.canonicalClassDefKey, isSelfForCls)
                        }
                    }
                    for (const extDesc of externalStaticMatchClasses) {
                        if (item.qualifiedName === `${extDesc.qualifiedClassName}.${target.memberName}`) {
                            const memberComp = item.components[item.components.length - 1]
                            unresolved.push({
                                causeCode: 'inheritance',
                                uri: codeInfo.uri,
                                range: memberComp.range,
                                expression: item.qualifiedName,
                                reason: `Exact import of inherited static method through external subclass "${extDesc.qualifiedClassName}" cannot be automatically verified/rewritten.`
                            })
                        }
                    }
                }
            }
        }
    }

    // ------------------------------------------------------------------------
    // Pass 4: Meta-Class & Metadata References (for `class` targets)
    // ------------------------------------------------------------------------
    if (target.kind === 'class' && sourceIndex != null) {
        const metaAnalysis = analyzeFileMetaClassReferences(codeInfo, sourceIndex, ownedScopes)
        for (const metaRef of metaAnalysis.references) {
            if (metaRef.qualifiedName === target.qualifiedName && metaRef.components.length > 0) {
                const terminalComp = metaRef.components[metaRef.components.length - 1]
                const isSelf = isSameClassAggregate && target.packageName.length === 0
                candidates.push({
                    uri: codeInfo.uri,
                    range: terminalComp.range,
                    scopeKey: 'meta',
                    rawExpression: metaRef.qualifiedName,
                    resolveExpressions: [metaRef.qualifiedName],
                    expectedTargetKey: target.canonicalDefKey,
                    directSameFileMatch: isSelf,
                    includeMatchWhenAmbiguous: true,
                    matchSource: 'metaclass'
                })
            }
        }
        for (const amb of metaAnalysis.ambiguous) {
            unresolved.push({
                causeCode: 'ambiguous_reference',
                uri: codeInfo.uri,
                range: amb.range,
                expression: amb.expression,
                reason: amb.reason
            })
        }
    }

    // ------------------------------------------------------------------------
    // Static-Method Variable-Receiver & Chained/Dynamic Receiver Checks
    // (`v.memberName`, `obj.(m)()`, `objs(1).memberName()`, `getObj().memberName()`)
    // ------------------------------------------------------------------------
    if (isStaticMethodTarget(target)) {
        const typedProps = sourceIndex != null
            ? parseTypedProperties(sourceIndex, codeInfo.associatedClassInfo)
            : new Map<string, string>()
        const seenReceiverUnresolved = new Set<string>()
        const pushReceiverUnresolved = (range: Range, expression: string, reason: string, fullExprStart?: Position): void => {
            const k = `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${expression}`
            if (seenReceiverUnresolved.has(k)) {
                return
            }
            // Avoid double-reporting a dynamic/chained expression already flagged by Pass 1/2 on the same line
            if (
                fullExprStart != null &&
                (
                    unresolved.some(existing =>
                        existing.range.start.line === fullExprStart.line &&
                        existing.range.start.character >= fullExprStart.character &&
                        existing.range.start.character <= range.end.character
                    ) ||
                    candidates.some(existing =>
                        existing.ambiguousReason != null &&
                        existing.range.start.line === fullExprStart.line &&
                        existing.range.start.character >= fullExprStart.character &&
                        existing.range.start.character <= range.end.character
                    )
                )
            ) {
                return
            }
            seenReceiverUnresolved.add(k)
            unresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: codeInfo.uri,
                range,
                expression,
                reason
            })
        }

        const assocClassdef = codeInfo.associatedClassInfo?.classdefInfo
        const classdefUri = assocClassdef?.parentScope.codeInfo.uri ?? file.uri
        const isPropertyTypeProvablyIncompatible = async (propName: string): Promise<boolean> => {
            const propType = typedProps.get(propName)
            if (propType == null || receiverResolutionDeps == null) {
                return false
            }
            // Classdef property types resolve in the classdef file's scope (no method imports);
            // check workspace/external/private class resolution BEFORE builtin primitive fallback.
            const resolved = await resolveClassByName(propType, classdefUri, undefined, receiverResolutionDeps)
            if (resolved.kind === 'workspace_class') {
                return isWorkspaceClassKeyProvablyIncompatible(
                    resolved.canonicalKey,
                    target.canonicalClassDefKey,
                    staticInheritance?.hierarchy ?? null,
                    staticInheritance?.inheritingSubclassKeys ?? new Set()
                )
            }
            if (resolved.kind === 'primitive_type') {
                return isPrimitiveTypeProvablyIncompatible(
                    resolved.qualifiedName,
                    target.canonicalClassDefKey,
                    target.qualifiedClassName,
                    staticInheritance?.hierarchy ?? null,
                    staticInheritance?.inheritingSubclassKeys ?? new Set()
                )
            }
            return false
        }

        for (const ctx of ownedScopes) {
            const rawSelfVar = ctx.scope instanceof MatlabFunctionScopeInfo &&
                assocClassdef != null &&
                ctx.scope.parentScope === assocClassdef
                ? getDirectPresumedClassInstanceName(ctx.scope)
                : null
            const guaranteedSelfVar = rawSelfVar != null &&
                ctx.scope instanceof MatlabFunctionScopeInfo &&
                sourceIndex != null &&
                rawSelfVar !== 'varargin' &&
                (ctx.scope.functionInfo.isConstructor || hasSingleExplicitParameter(sourceIndex, ctx.scope, rawSelfVar)) &&
                hasSingleWholeVarDefinition(ctx.scope, rawSelfVar) &&
                !hasDescendantNestedWriteToVar(ctx.scope, rawSelfVar, sourceIndex) &&
                !hasScopeDynamicTaint(ctx.scope)
                ? rawSelfVar
                : null

            const isRootVarProvablyIncompatible = async (rootVarName: string): Promise<boolean> => {
                if (receiverResolutionDeps == null || sourceIndex == null) {
                    return false
                }
                const resolvedRecv = await resolveStaticReceiverClass(
                    rootVarName,
                    ctx,
                    codeInfo,
                    file.uri,
                    sourceIndex,
                    ownedScopes,
                    receiverResolutionDeps
                )
                if (resolvedRecv.kind === 'primitive_type') {
                    return isPrimitiveTypeProvablyIncompatible(
                        resolvedRecv.qualifiedName,
                        target.canonicalClassDefKey,
                        target.qualifiedClassName,
                        staticInheritance?.hierarchy ?? null,
                        staticInheritance?.inheritingSubclassKeys ?? new Set()
                    )
                }
                if (resolvedRecv.kind === 'workspace_class') {
                    return isWorkspaceClassKeyProvablyIncompatible(
                        resolvedRecv.canonicalKey,
                        target.canonicalClassDefKey,
                        staticInheritance?.hierarchy ?? null,
                        staticInheritance?.inheritingSubclassKeys ?? new Set()
                    )
                }
                return false
            }

            for (const varInfo of ctx.scope.variables.values()) {
                for (const varRef of varInfo.references) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, varRef.components)
                        : {
                                components: varRef.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }
                    const rootVarName = comps[0].name
                    const rootPos = comps[0].range.start
                    const rootVarTainted = isVarTaintedByRunOrEvalAt(fileKey, ctx.scopeKey, rootVarName, rootPos, runSuppression)

                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== target.memberName) {
                            continue
                        }
                        // Skip ONLY if receiver has a provably incompatible static type AND was not tainted by an earlier run/eval
                        let skipIncompatible = false
                        if (!rootVarTainted) {
                            if (k === 1) {
                                skipIncompatible = await isRootVarProvablyIncompatible(rootVarName)
                            } else if (k === 2 && guaranteedSelfVar != null && rootVarName === guaranteedSelfVar) {
                                skipIncompatible = await isPropertyTypeProvablyIncompatible(comps[1].name)
                            }
                        }

                        if (!skipIncompatible) {
                            pushReceiverUnresolved(
                                comps[k].range,
                                comps.slice(0, k + 1).map(c => c.name).join('.'),
                                rootVarTainted
                                    ? `Run-tainted receiver access could invoke static method ${target.qualifiedClassName}.${target.memberName} via an instance.`
                                    : `Untyped receiver access could invoke static method ${target.qualifiedClassName}.${target.memberName} via an instance.`
                            )
                        }
                    }

                    // Dynamic (`obj.(m)()`), indexed (`objs(1).baseStatic()`), chained, or ambiguous receiver access
                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            let skipIncompatible = false
                            if (!rootVarTainted && !recovered.parseAmbiguous && inspected.kind !== 'no_match' && inspected.kind !== 'ambiguous' && !inspected.sawCallOrBrace) {
                                if (comps.length === 1) {
                                    skipIncompatible = await isRootVarProvablyIncompatible(rootVarName)
                                } else if (comps.length === 2 && guaranteedSelfVar != null && rootVarName === guaranteedSelfVar) {
                                    skipIncompatible = await isPropertyTypeProvablyIncompatible(comps[1].name)
                                }
                            }
                            if (
                                !skipIncompatible &&
                                !recovered.parseAmbiguous &&
                                inspected.kind === 'dynamic' &&
                                staticInheritance?.hasCustomIndexingOverload !== true
                            ) {
                                // Rule 1: `obj.(expr) = rhs` is always field/property assignment, never a static method call.
                                // Rule 2: A zero-output static method (`function m(...)`) unconditionally throws
                                // `MATLAB:TooManyOutputs` in any value-producing expression (`x = s.(k)`, `f(s.(k))`, `s.(k).p`).
                                if (
                                    isDirectDynamicLhsAssignment(sourceIndex, exprEnd) ||
                                    (staticInheritance?.requiresInput === true &&
                                        !/^\((?!\s*:\s*\))/.test(sourceIndex.text.slice(skipForwardWsAndContinuations(sourceIndex.text, exprEnd)))) ||
                                    (
                                        staticInheritance?.targetHasZeroDeclaredOutputs === true &&
                                        isProvablyValueProducingExpression(sourceIndex, exprStart, exprEnd)
                                    )
                                ) {
                                    skipIncompatible = true
                                }
                            }
                            if (!skipIncompatible) {
                                const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                                    ? inspected.memberRange
                                    : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                                const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                                pushReceiverUnresolved(
                                    exprRange,
                                    exprText,
                                    `Dynamic, indexed, chained, or ambiguous receiver access "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                                    comps[0].range.start
                                )
                            }
                        }
                    }
                }
            }

            // Also inspect chained/dynamic calls on function call results (e.g. `getObj().baseStatic()`, `getObj().(m)()`)
            if (sourceIndex != null) {
                for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
                    for (const ref of refInfo.references) {
                        const recovered = recoverDottedChainAt(sourceIndex, ref.components)
                        if (
                            recovered.components.length === 0 ||
                            (!recovered.hasDynamicMemberAccess && !recovered.hasChainedAccessAfterCallOrIndex && !recovered.parseAmbiguous)
                        ) {
                            continue
                        }
                        const tailEndOffset = sourceIndex.positionToOffset(recovered.components[recovered.components.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(recovered.components[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                                ? inspected.memberRange
                                : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                            const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                            pushReceiverUnresolved(
                                exprRange,
                                exprText,
                                `Dynamic or chained call-result access "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                                recovered.components[0].range.start
                            )
                        }
                    }
                }
            }
        }

        // Also inspect chained/dynamic calls on class expressions (e.g. `Factory.make().baseStatic()`, `Factory.(m)()`)
        if (sourceIndex != null) {
            for (const classRefInfo of codeInfo.classReferences.values()) {
                for (const classRef of classRefInfo.references) {
                    const split = splitClassRefComponents(sourceIndex, classRef)
                    const recovered = recoverDottedChainAt(sourceIndex, split)
                    if (
                        recovered.components.length === 0 ||
                        (!recovered.hasDynamicMemberAccess && !recovered.hasChainedAccessAfterCallOrIndex && !recovered.parseAmbiguous)
                    ) {
                        continue
                    }
                    const tailEndOffset = sourceIndex.positionToOffset(recovered.components[recovered.components.length - 1].range.end)
                    const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, target.memberName)
                    if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                        const exprStart = sourceIndex.positionToOffset(recovered.components[0].range.start)
                        const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                        const exprRange = inspected.kind === 'matched_member' && inspected.memberRange != null
                            ? inspected.memberRange
                            : sourceIndex.rangeFromOffsets(exprStart, Math.max(exprStart, exprEnd))
                        const exprText = sourceIndex.text.slice(exprStart, Math.max(exprStart, exprEnd))
                        pushReceiverUnresolved(
                            exprRange,
                            exprText,
                            `Dynamic or chained class expression "${exprText}" could invoke static method ${target.qualifiedClassName}.${target.memberName}.`,
                            recovered.components[0].range.start
                        )
                    }
                }
            }
        }
    }

    return { candidates, unresolved }
}

/**
 * Computes the EXACT set of leading identifiers that can initiate a reference to `target`
 * inside a scope with `activeImports` (so unrelated middle package segments such as `scenario`
 * in `aa.scenario.compile` do NOT cause false collisions when `aa.*` is not imported).
 */
function collectTargetLeadingNamesForScope (
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor | TestMethodTargetDescriptor,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    activeImports: ActiveImportsSnapshot
): Set<string> {
    const names = new Set<string>()
    const qualifiedCandidates: string[] = []
    if (target.kind === 'public_function' || target.kind === 'class') {
        qualifiedCandidates.push(target.qualifiedName)
    } else if (target.kind === 'test_method') {
        qualifiedCandidates.push(target.qualifiedClassName)
        qualifiedCandidates.push(target.name)
    } else {
        for (const cls of staticMatchClasses) {
            qualifiedCandidates.push(cls.qualifiedClassName)
            qualifiedCandidates.push(`${cls.qualifiedClassName}.${target.memberName}`)
        }
    }

    for (const qual of qualifiedCandidates) {
        const parts = qual.split('.').filter(p => p.length > 0)
        if (parts.length === 0) {
            continue
        }
        // Always include the top-level leading identifier (`aa` for `aa.scenario.compile`, `foo` for `foo`)
        names.add(parts[0])

        if (activeImports.isAmbiguous) {
            // Ambiguous imports could expose any suffix segment
            for (const p of parts) {
                names.add(p)
            }
            continue
        }

        for (const [alias, exactQualified] of activeImports.exactByAlias.entries()) {
            if (qual === exactQualified || qual.startsWith(`${exactQualified}.`)) {
                names.add(alias)
            }
        }

        for (const wc of activeImports.wildcardPrefixes) {
            if (qual.startsWith(`${wc}.`)) {
                const rem = qual.slice(wc.length + 1)
                const firstRem = rem.split('.')[0]
                if (firstRem.length > 0) {
                    names.add(firstRem)
                }
            }
        }
    }
    return names
}

function collectScopeDefinedVariables (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    sourceIndex: SourceIndex | null,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[] = []
): Set<string> {
    const vars = new Set<string>()
    const collectFrom = (s: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo): void => {
        for (const g of s.globals.keys()) {
            vars.add(g)
        }
        if (s instanceof MatlabFunctionScopeInfo) {
            for (const a of s.inputArgs) {
                vars.add(a)
            }
            for (const o of s.outputArgs) {
                vars.add(o)
            }
            if (sourceIndex != null) {
                for (const p of parsePersistentDeclarations(sourceIndex, s).keys()) {
                    vars.add(p)
                }
            }
        }
        for (const [vName, vInfo] of s.variables.entries()) {
            if (vInfo.definitions.length > 0) {
                vars.add(vName)
            }
        }
    }
    for (const parent of parentFunctionScopes) {
        collectFrom(parent)
    }
    collectFrom(scope)
    return vars
}

/**
 * Collects caller variables that can actually exist in the caller's workspace AT `runPos`.
 * When `insideLoop` is false, local variable definitions strictly AFTER `runPos` are excluded
 * (so e.g. `scenario = aa.scenario.compile(...)` at line 47 cannot leak into `run(startup.m)` at line 14).
 */
function collectCallerVariablesAtRunPoint (
    scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo,
    runPos: Position,
    sourceIndex: SourceIndex | null,
    parentFunctionScopes: readonly MatlabFunctionScopeInfo[],
    insideLoop: boolean
): Set<string> {
    if (insideLoop) {
        return collectScopeDefinedVariables(scope, sourceIndex, parentFunctionScopes)
    }
    const vars = new Set<string>()
    // Parent scopes (shared nested variables) are conservatively included in full
    for (const parent of parentFunctionScopes) {
        for (const v of collectScopeDefinedVariables(parent, sourceIndex)) {
            vars.add(v)
        }
    }
    for (const g of scope.globals.keys()) {
        vars.add(g)
    }
    if (scope instanceof MatlabFunctionScopeInfo) {
        for (const a of scope.inputArgs) {
            vars.add(a)
        }
        for (const o of scope.outputArgs) {
            vars.add(o)
        }
        if (sourceIndex != null) {
            for (const p of parsePersistentDeclarations(sourceIndex, scope).keys()) {
                vars.add(p)
            }
        }
    }
    for (const [vName, vInfo] of scope.variables.entries()) {
        for (const def of vInfo.definitions) {
            if (isPositionAtOrBefore(def.range.start, runPos)) {
                vars.add(vName)
                break
            }
        }
    }
    return vars
}

/**
 * Collects all leading identifier names actually referenced in a script's global body.
 */
function collectScriptReferencedLeadingNames (
    codeInfo: MatlabCodeInfo,
    dynamic: FileDynamicDispatchAnalysis
): Set<string> {
    const names = new Set<string>()
    const globalScope = codeInfo.globalScopeInfo
    for (const refInfo of globalScope.functionOrUnboundReferences.values()) {
        for (const ref of refInfo.references) {
            if (ref.components.length > 0 && ref.components[0].name.length > 0) {
                names.add(ref.components[0].name)
            }
        }
    }
    for (const [varName, varInfo] of globalScope.variables.entries()) {
        if (varInfo.references.length > 0) {
            names.add(varName)
        }
    }
    for (const classRefInfo of codeInfo.classReferences.values()) {
        for (const classRef of classRefInfo.references) {
            const first = classRef.name.split('.')[0]
            if (first.length > 0) {
                names.add(first)
            }
        }
    }
    for (const call of dynamic.stringDispatchCalls) {
        if (call.scopeKey !== 'global') {
            continue
        }
        for (const lt of call.literalTargets) {
            if (lt.components.length > 0 && lt.components[0].name.length > 0) {
                names.add(lt.components[0].name)
            }
        }
    }
    return names
}

function buildStringDispatchCandidates (
    call: FileDynamicDispatchAnalysis['stringDispatchCalls'][number],
    file: PreparedFile,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor,
    staticMatchClasses: readonly StaticMatchClassDescriptor[],
    externalStaticMatchClasses: readonly ExternalStaticMatchClassDescriptor[],
    candidates: CandidateToVerify[],
    unresolved: UnresolvedCandidateInfo[]
): void {
    const fileUri = file.uri
    if (call.isUnresolved) {
        unresolved.push({
            causeCode: 'dynamic_dispatch',
            uri: fileUri,
            range: call.range,
            expression: call.expression,
            reason: call.unresolvedReason ?? `Dynamic ${call.kind} dispatch cannot be statically resolved.`
        })
        return
    }

    const activeImports = call.importTable.getScopeImports()
    const useImports = call.kind === 'feval' || call.kind === 'str2func'

    for (const litTarget of call.literalTargets) {
        const comps = litTarget.components
        if (comps.length === 0) {
            continue
        }
        const names = comps.map(c => c.name)
        const rawExpr = names.join('.')
        const candidateExprs = useImports
            ? buildImportExpandedExpressions(names, activeImports)
            : [rawExpr]

        if (target.kind === 'public_function') {
            if (candidateExprs.includes(target.qualifiedName)) {
                candidates.push({
                    uri: fileUri,
                    range: comps[comps.length - 1].range,
                    scopeKey: call.scopeKey,
                    rawExpression: call.expression,
                    resolveExpressions: [target.qualifiedName],
                    expectedTargetKey: target.canonicalDefKey,
                    directSameFileMatch: file.key === target.canonicalDefKey && target.packageName.length === 0 && names.length === 1,
                    includeMatchWhenAmbiguous: true,
                    ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                    matchSource: 'string_dispatch'
                })
            } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, target.qualifiedName)) {
                unresolved.push({
                    causeCode: 'ambiguous_reference',
                    uri: fileUri,
                    range: litTarget.fullRange,
                    expression: rawExpr,
                    reason: activeImports.ambiguityReasons.join(' ')
                })
            }
        } else if (target.kind === 'class') {
            // Direct class name (`feval('MyClass')`, `runtests('TestFoo')`, `runtests('TestFoo/testBar')`, `str2func('MyClass.staticFn')`)
            for (let k = 0; k < comps.length; k++) {
                if (comps[k].name !== target.name) {
                    continue
                }
                const prefixNames = names.slice(0, k + 1)
                const prefixExprs = useImports
                    ? buildImportExpandedExpressions(prefixNames, activeImports)
                    : [prefixNames.join('.')]
                if (prefixExprs.includes(target.qualifiedName)) {
                    candidates.push({
                        uri: fileUri,
                        range: comps[k].range,
                        scopeKey: call.scopeKey,
                        rawExpression: call.expression,
                        resolveExpressions: [target.qualifiedName],
                        expectedTargetKey: target.canonicalDefKey,
                        directSameFileMatch: belongsToClass(file, target.canonicalDefKey) && target.packageName.length === 0 && prefixNames.length === 1,
                        includeMatchWhenAmbiguous: true,
                        ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                        matchSource: 'string_dispatch'
                    })
                } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(prefixNames, target.qualifiedName)) {
                    unresolved.push({
                        causeCode: 'ambiguous_reference',
                        uri: fileUri,
                        range: comps[k].range,
                        expression: prefixNames.join('.'),
                        reason: activeImports.ambiguityReasons.join(' ')
                    })
                }
            }
        } else {
            // Static method (`feval('pkg.Class.staticFn')`, `str2func('Sub.staticFn')`, `import pkg.Class.staticFn; feval('staticFn')`, `runtests('Class/staticFn')`)
            for (const clsDesc of staticMatchClasses) {
                const fullStatic = `${clsDesc.qualifiedClassName}.${target.memberName}`
                if (call.kind === 'runtests' && litTarget.testMethodName === target.memberName && litTarget.testMethodRange != null) {
                    if (rawExpr === clsDesc.qualifiedClassName) {
                        candidates.push({
                            uri: fileUri,
                            range: litTarget.testMethodRange,
                            scopeKey: call.scopeKey,
                            rawExpression: call.expression,
                            resolveExpressions: [clsDesc.qualifiedClassName],
                            expectedTargetKey: clsDesc.canonicalClassDefKey,
                            directSameFileMatch: belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0,
                            includeMatchWhenAmbiguous: true,
                            matchSource: 'string_dispatch'
                        })
                    }
                    continue
                }
                if (names[names.length - 1] !== target.memberName) {
                    continue
                }
                if (candidateExprs.includes(fullStatic)) {
                    candidates.push({
                        uri: fileUri,
                        range: comps[comps.length - 1].range,
                        scopeKey: call.scopeKey,
                        rawExpression: call.expression,
                        resolveExpressions: [clsDesc.qualifiedClassName],
                        expectedTargetKey: clsDesc.canonicalClassDefKey,
                        directSameFileMatch: belongsToClass(file, clsDesc.canonicalClassDefKey) && clsDesc.packageName.length === 0 && names.length === 2,
                        includeMatchWhenAmbiguous: true,
                        ambiguousReason: useImports && activeImports.isAmbiguous ? activeImports.ambiguityReasons.join(' ') : undefined,
                        matchSource: 'string_dispatch'
                    })
                } else if (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, fullStatic)) {
                    unresolved.push({
                        causeCode: 'ambiguous_reference',
                        uri: fileUri,
                        range: litTarget.fullRange,
                        expression: rawExpr,
                        reason: activeImports.ambiguityReasons.join(' ')
                    })
                }
            }
            // External inheriting subclasses: emit fail-closed unresolved candidates for string dispatch
            for (const extDesc of externalStaticMatchClasses) {
                const fullExtStatic = `${extDesc.qualifiedClassName}.${target.memberName}`
                if (call.kind === 'runtests' && litTarget.testMethodName === target.memberName && litTarget.testMethodRange != null) {
                    if (rawExpr === extDesc.qualifiedClassName) {
                        unresolved.push({
                            causeCode: 'inheritance',
                            uri: fileUri,
                            range: litTarget.testMethodRange,
                            expression: call.expression,
                            reason: `String dispatch via external subclass "${extDesc.qualifiedClassName}" inherits static method "${target.qualifiedClassName}.${target.memberName}" and cannot be automatically verified/rewritten.`
                        })
                    }
                    continue
                }
                if (names[names.length - 1] !== target.memberName) {
                    continue
                }
                if (
                    candidateExprs.includes(fullExtStatic) ||
                    (useImports && activeImports.isAmbiguous && isSuffixOfQualifiedName(names, fullExtStatic))
                ) {
                    unresolved.push({
                        causeCode: 'inheritance',
                        uri: fileUri,
                        range: litTarget.fullRange,
                        expression: call.expression,
                        reason: `String dispatch via external subclass "${extDesc.qualifiedClassName}" inherits static method "${target.qualifiedClassName}.${target.memberName}" and cannot be automatically verified/rewritten.`
                    })
                }
            }
        }
    }
}

async function resolveRunTargetScriptKey (
    runCall: FileDynamicDispatchAnalysis['runCalls'][number],
    callerUri: string,
    effectiveEligibleKeys: ReadonlySet<string>,
    deps: CrossFileReferencesDependencies,
    effectiveCwd: string | null = null,
    hasCdInScope: boolean = false,
    isNestedScriptCwd: boolean = false
): Promise<{ status: 'resolved', scriptKey: string, scriptUri: string } | { status: 'unresolved', reason: string }> {
    const runResolver = new MatlabRunResolver({
        pathResolver: deps.pathResolver,
        lookupEntry: (_uri: string, canonicalKey: string) =>
            effectiveEligibleKeys.has(canonicalKey)
                ? deps.fileInfoIndex.getEntryByCanonicalKey(canonicalKey)
                : undefined,
        isUriInWorkspace: () => true,
        allowExternal: false,
        requireCommittedSourceEvidence: false
    })
    const resolution = await runResolver.resolve(runCall, {
        callerUri,
        synchronizedWorkingDirectory: effectiveCwd,
        isNestedScript: isNestedScriptCwd,
        hasCdInScope
    })
    if (resolution.status === 'local') {
        return {
            status: 'resolved',
            scriptKey: resolution.canonicalKey,
            scriptUri: resolution.uri
        }
    }
    if (resolution.status === 'external') {
        return {
            status: 'unresolved',
            reason: `Target of ${runCall.expression} is outside the indexed workspace.`
        }
    }
    return resolution
}

/**
 * A TestClassSetup path is live for the test methods. Its matching teardown
 * ends that lifetime. Require a single possible provider for this qualified
 * function, including other paths outside the workspace. References are still
 * individually bound in their original caller context below.
 */
async function verifyTestPackageRoot (
    root: string,
    target: Extract<TargetDescriptor, { kind: 'public_function' }>,
    entries: ReadonlySet<string>,
    active: readonly string[]
): Promise<boolean> {
    const folders = target.qualifiedName.split('.').slice(0, -1).map(name => '+' + name)
    const relative = path.join(...folders, target.name + '.m')
    if (canonicalFileKey(path.join(root, relative)) !== target.canonicalDefKey) return false
    const canonicalRoot = canonicalFileKey(root)
    if (!active.some(dir => canonicalFileKey(dir) === canonicalRoot)) return false
    const suffix = '/' + relative.replace(/\\/g, '/').toLowerCase()
    for (const key of entries) {
        if (key !== target.canonicalDefKey && key.replace(/\\/g, '/').toLowerCase().endsWith(suffix)) return false
    }
    if (!(await verifyAddpathMutation([root], 'begin', active)).safe) return false
    // A second package root can capture the name after teardown, even when
    // addpath leaves the initial order unchanged.
    for (const dir of active) {
        if (canonicalFileKey(dir) === canonicalRoot) continue
        try {
            await fs.access(path.join(dir, folders[0]))
            return false
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
        }
    }
    return true
}

async function verifyAndScanEntries (
    entryKeys: Iterable<string>,
    target: WorkspaceTargetDescriptor | StaticMethodTargetDescriptor | TestMethodTargetDescriptor,
    deps: CrossFileReferencesDependencies,
    skippedKeys: ReadonlySet<string>,
    staticInheritance?: StaticInheritanceContext
): Promise<ScanResult> {
    const occurrences = new ReferenceOccurrenceCollector()
    const unresolvedCandidates: UnresolvedCandidateInfo[] = []
    const extraFailedFiles: string[] = []
    const allCandidates: CandidateToVerify[] = []
    const capturedInvocations = new Map<string, UnresolvedCandidateInfo[]>()

    if (staticInheritance != null) {
        unresolvedCandidates.push(...staticInheritance.hierarchyIssues)
    }

    const entryKeySet = new Set<string>(entryKeys)
    const staticMatchClasses: readonly StaticMatchClassDescriptor[] =
        isStaticMethodTarget(target)
            ? (staticInheritance?.matchClasses ?? [{
                    canonicalClassDefKey: target.canonicalClassDefKey,
                    className: target.className,
                    packageName: target.packageName,
                    qualifiedClassName: target.qualifiedClassName
                }])
            : []
    const externalStaticMatchClasses = staticInheritance?.externalMatchClasses ?? []
    const targetDisplayName = isStaticMethodTarget(target)
        ? `${target.qualifiedClassName}.${target.memberName}`
        : (target.kind === 'test_method'
                ? `${target.qualifiedClassName}.${target.name}`
                : target.qualifiedName)
    // Script execution and directory changes affect the file that owns
    // the declaration. Public static and test methods use the class file.
    const binding = target.kind === 'public_function'
        ? target
        : ((target.kind === 'static_method' || target.kind === 'test_method')
                ? {
                        name: target.className,
                        qualifiedName: target.qualifiedClassName,
                        defUri: target.classDefUri,
                        canonicalDefKey: target.kind === 'static_method' ? target.canonicalClassDefKey : target.canonicalDefKey
                    }
                : undefined)
    const targetLeadingNamesCache = new WeakMap<ActiveImportsSnapshot, ReadonlySet<string>>()
    const getTargetLeadingNames = (activeImports: ActiveImportsSnapshot): ReadonlySet<string> => {
        const cached = targetLeadingNamesCache.get(activeImports)
        if (cached != null) {
            return cached
        }
        const names = collectTargetLeadingNamesForScope(target, staticMatchClasses, activeImports)
        targetLeadingNamesCache.set(activeImports, names)
        return names
    }

    // Phase 1: Parse scopes + Pass 5 dynamic dispatch metadata for every scanned file
    const inheritNestedImports = deps.inheritNestedImports !== false
    const preparedByKey = new Map<string, PreparedFile>()
    const PATH_EVAL_BUILTINS = ['mfilename', 'fileparts', 'fullfile', 'string', 'pwd', 'which', 'onCleanup', 'path',
        'tempname', 'mkdir', 'rmfield', 'struct', 'restoredefaultpath', 'addpath', 'runtests'] as const
    const SHIPPED_PATH_BUILTIN_REL_PATHS: Readonly<Record<string, readonly string[]>> = {
        fullfile: [
            path.join('toolbox', 'matlab', 'io', 'filesystem', 'fullfile.m'),
            path.join('toolbox', 'matlab', 'iofun', 'fullfile.m')
        ],
        fileparts: [
            path.join('toolbox', 'matlab', 'io', 'filesystem', 'fileparts.m'),
            path.join('toolbox', 'matlab', 'iofun', 'fileparts.m')
        ],
        mfilename: [
            path.join('toolbox', 'matlab', 'lang', 'mfilename.m')
        ],
        onCleanup: [path.join('toolbox', 'matlab', 'lang', 'onCleanup.m')],
        path: [path.join('toolbox', 'matlab', 'general', 'path.m')],
        addpath: [path.join('toolbox', 'matlab', 'general', 'addpath.m')],
        runtests: [path.join('toolbox', 'matlab', 'testframework', 'unittest', 'core', 'runtests.m')],
        tempname: [path.join('toolbox', 'matlab', 'io', 'filesystem', 'tempname.m')],
        rmfield: [path.join('toolbox', 'matlab', 'datatypes', 'struct', 'rmfield.m')],
        restoredefaultpath: [path.join('toolbox', 'local', 'restoredefaultpath.m')],
        pwd: [path.join('toolbox', 'matlab', 'general', 'pwd.m')]
    }
    const PATH_BUILTIN_MENTION_RE = /\b(?:mfilename|fileparts|fullfile|string|path|which)\b/
    const PATH_CONSUMER_MENTION_RE = /\b(?:addpath|run|runtests|cd)\b|\b(?:path|clear)\s*\(/
    let matlabRootLoaded = false
    let trustedShippedBuiltinKeysByName: Map<string, ReadonlySet<string>> | null = null

    const getTrustedShippedBuiltinKeys = async (): Promise<Map<string, ReadonlySet<string>> | null> => {
        if (!matlabRootLoaded) {
            matlabRootLoaded = true
            if (typeof deps.pathSynchronizer.getMatlabRoot === 'function') {
                const root = await deps.pathSynchronizer.getMatlabRoot()
                if (root != null && root.length > 0) {
                    const map = new Map<string, ReadonlySet<string>>()
                    for (const [name, relPaths] of Object.entries(SHIPPED_PATH_BUILTIN_REL_PATHS)) {
                        const keys = new Set(relPaths.map(rel => canonicalFileKey(path.join(root, rel))))
                        // matlabls.setupShadows captures the shipped implementation in toolbox/local.
                        // Only the wrapper loaded by this server forwards to that captured handle.
                        if (name === 'restoredefaultpath') {
                            keys.add(canonicalFileKey(path.resolve(__dirname, '..', 'matlab', 'shadows', name, name + '.m')))
                        }
                        map.set(name, keys)
                    }
                    trustedShippedBuiltinKeysByName = map
                }
            }
        }
        return trustedShippedBuiltinKeysByName
    }

    const detectOnPathShadowedPathBuiltins = async (
        entryUri: string,
        fileFsPath: string,
        sourceText: string
    ): Promise<ReadonlySet<string> | undefined> => {
        if (!PATH_BUILTIN_MENTION_RE.test(sourceText) || !PATH_CONSUMER_MENTION_RE.test(sourceText)) {
            return undefined
        }
        const shadowed = new Set<string>()
        const dirPath = fileFsPath.length > 0 ? path.dirname(fileFsPath) : ''
        const trustedMap = await getTrustedShippedBuiltinKeys()

        for (const builtinName of PATH_EVAL_BUILTINS) {
            if (!new RegExp(`\\b${builtinName}\\b`).test(sourceText)) {
                continue
            }
            // 1. Check same folder and `private/` folder (indexed keys AND disk)
            let localShadow = false
            if (dirPath.length > 0) {
                const candidatePaths = [
                    path.join(dirPath, `${builtinName}.m`),
                    path.join(dirPath, 'private', `${builtinName}.m`),
                    path.join(dirPath, `${builtinName}.p`),
                    path.join(dirPath, 'private', `${builtinName}.p`)
                ]
                for (const cand of candidatePaths) {
                    if (entryKeySet.has(canonicalFileKey(cand))) {
                        localShadow = true
                        break
                    }
                    try {
                        await fs.access(cand)
                        localShadow = true
                        break
                    } catch {
                        // absent
                    }
                }
            }
            if (localShadow) {
                shadowed.add(builtinName)
                continue
            }
            // 2. Check live MATLAB search path / current folder resolution via PathResolver:
            //    Accept ONLY exact shipped MATLAB definition file paths (never trusting the whole
            //    `toolbox/matlab` subtree where a custom shadowing file could live).
            const res = await resolveExpressionFileOnly(builtinName, entryUri, 'global', deps.pathResolver)
            if (res.status === 'error') {
                shadowed.add(builtinName)
            } else if (res.status === 'resolved') {
                const trustedKeys = trustedMap?.get(builtinName)
                const isExactShippedBuiltin = trustedKeys?.has(res.canonicalKey) === true
                if (!isExactShippedBuiltin) {
                    shadowed.add(builtinName)
                }
            }
        }

        return shadowed.size > 0 ? shadowed : undefined
    }

    for (const key of entryKeySet) {
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(key)
            : deps.fileInfoIndex.getEntryByCanonicalKey(key)
        if (entry == null || entry.status !== 'ok' || entry.codeInfo == null) {
            if (!skippedKeys.has(key)) {
                const failedUri = entry?.uri ?? (key.startsWith('file:') ? toCanonicalFileUri(key.slice(5)) : toCanonicalFileUri(key))
                extraFailedFiles.push(failedUri)
            }
            continue
        }
        const uri = entry.uri
        const associatedClassKey = entry.associatedClassKey
        const codeInfo = entry.codeInfo
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
        const fileFsPath = tryGetNormalizedFsPath(uri) ?? ''
        const shadowedPathBuiltins = sourceIndex != null
            ? await detectOnPathShadowedPathBuiltins(uri, fileFsPath, sourceIndex.text)
            : undefined
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes, shadowedPathBuiltins)
        const setup = dynamic.pathMutations.length > 0
            ? ownedScopes.find(ctx => ctx.scope === dynamic.pathMutations[0].scope)
            : undefined
        const isolated = setup != null && sourceIndex != null && dynamic.runCalls.length === 0 &&
            dynamic.evalCalls.length === 0 && dynamic.cdCalls.length === 0
        const setupContext = isolated ? { ...setup, codeInfo, shadowedPathBuiltins } : null
        const setupRoot = setupContext == null || sourceIndex == null
            ? null
            : testClassPathRoot(sourceIndex, setupContext, fileFsPath, dynamic.pathMutations)
        const scopedRoot = setupContext == null || sourceIndex == null
            ? null
            : scopedPathAddition(sourceIndex, setupContext, fileFsPath, dynamic.pathMutations)
        const restoresPath = setupContext != null && sourceIndex != null && dynamic.pathMutations.length === 1 &&
            isTestPathRestore(sourceIndex, setupContext, dynamic.pathMutations[0])
        const visits = sourceIndex == null || dynamic.cdCalls.length < 2
            ? []
            : ownedScopes.flatMap(ctx => privateDirectoryVisits(
                sourceIndex, { ...ctx, codeInfo, shadowedPathBuiltins },
                dynamic.cdCalls.filter(call => call.scope === ctx.scope)
            ))
        const verifiedClears = new Set<string>()
        if (binding != null && shadowedPathBuiltins?.has('which') !== true) {
            for (const ctx of ownedScopes) {
                for (const ev of ctx.importTable.events) {
                    if (ev.kind !== 'ambiguous' || ev.expression == null || ev.isInherited === true ||
                        ctx.scope.variables.has('which') || ctx.scope.functionScopes.has('which') ||
                        codeInfo.globalScopeInfo.functionScopes.has('which')) continue
                    const match = /^clear\(\s*which\(\s*'(\w+(?:\.\w+)+)'\s*\)\s*\)$/.exec(ev.expression)
                    if (match == null) continue
                    const resolved = await resolveExpressionFileOnly(match[1], uri, ctx.scopeKey, deps.pathResolver)
                    if (resolved.status === 'resolved' && entryKeySet.has(resolved.canonicalKey) &&
                        resolved.canonicalKey !== binding.canonicalDefKey) {
                        verifiedClears.add(`${ev.position.line}:${ev.position.character}:${ev.reason}`)
                    }
                }
            }
        }
        const fixtureRoot = sourceIndex != null && dynamic.cdCalls.length === 3 && dynamic.pathMutations.length === 0 &&
            dynamic.runCalls.length === 0 && dynamic.evalCalls.length === 0
            ? fixtureDirectoryVisit(sourceIndex, fileFsPath, dynamic.cdCalls, shadowedPathBuiltins)
            : null
        preparedByKey.set(key, {
            shadowedPathBuiltins,
            verifiedClears,
            fixtureRoot,
            restoresPath,
            scopedRoot,
            visits,
            setupRoot,
            key,
            uri,
            associatedClassKey,
            codeInfo,
            sourceIndex,
            ownedScopes,
            dynamic,
            inheritNestedImports
        })
    }

    // Phase 2: Resolve `run(...)` calls, analyze bidirectional variable injection & path mutations (Pass 5)
    const scriptInjectedVarsAfterRunByScope = new Map<string, Array<{ varName: string, afterPos: Position }>>()
    const callerInjectedVarsByScriptKey = new Map<string, Set<string>>()
    const unresolvedRunOrEvalAfterByScope = new Map<string, Position[]>()
    // Track per-scope injected variables from earlier `run(...)` calls to validate later `addpath(v)` / `run(v)`
    const earlierRunStateByScope = new Map<string, Array<{ afterPos: Position, injectedVars: ReadonlySet<string> | 'all' }>>()

    const addEarlierRunState = (scopeId: string, afterPos: Position, injectedVars: ReadonlySet<string> | 'all'): void => {
        let list = earlierRunStateByScope.get(scopeId)
        if (list == null) {
            list = []
            earlierRunStateByScope.set(scopeId, list)
        }
        list.push({ afterPos, injectedVars })
    }

    const addUnresolvedRunOrEvalAfter = (scopeId: string, pos: Position): void => {
        let list = unresolvedRunOrEvalAfterByScope.get(scopeId)
        if (list == null) {
            list = []
            unresolvedRunOrEvalAfterByScope.set(scopeId, list)
        }
        list.push(pos)
    }

    interface TransitiveScriptNode {
        readonly key: string
        readonly uri: string
        readonly importTable: ScopeImportTable
        readonly referencedLeadingNames: ReadonlySet<string>
    }

    interface SuccessfulTransitiveScriptInfo {
        readonly ok: true
        readonly vars: ReadonlySet<string>
        readonly scripts: readonly TransitiveScriptNode[]
    }

    const transitiveScriptInfoCache = new Map<string, SuccessfulTransitiveScriptInfo>()
    const collectTransitiveScriptInfo = async (
        scriptKey: string,
        visiting: Set<string>
    ): Promise<SuccessfulTransitiveScriptInfo | { ok: false, reason: string }> => {
        if (visiting.has(scriptKey)) {
            return { ok: false, reason: 'Recursive run(...) cycle between MATLAB scripts cannot be statically verified.' }
        }
        const cached = transitiveScriptInfoCache.get(scriptKey)
        if (cached != null) {
            return cached
        }
        const scriptPrep = preparedByKey.get(scriptKey)
        if (scriptPrep == null) {
            return { ok: false, reason: 'Resolved run(...) script is not available in the workspace index.' }
        }
        if (scriptPrep.dynamic.hasGlobalScriptClearOrLoad) {
            return { ok: false, reason: `Resolved run(...) script "${scriptPrep.uri}" invokes clear/load and cannot be statically verified.` }
        }
        const globalCtx = scriptPrep.ownedScopes.find(s => s.scopeKey === 'global')
        const vars = collectScopeDefinedVariables(scriptPrep.codeInfo.globalScopeInfo, scriptPrep.sourceIndex)
        const scripts: TransitiveScriptNode[] = [{
            key: scriptKey,
            uri: scriptPrep.uri,
            importTable: globalCtx?.importTable ?? EMPTY_SCOPE_IMPORT_TABLE,
            referencedLeadingNames: collectScriptReferencedLeadingNames(scriptPrep.codeInfo, scriptPrep.dynamic)
        }]

        const scriptFsPath = tryGetNormalizedFsPath(scriptPrep.uri)
        // MATLAB's `run` temporarily changes CWD to the executed script's folder while running it
        const scriptCwd = scriptFsPath != null ? path.dirname(scriptFsPath) : null
        const scriptHasCd = scriptPrep.dynamic.scopesWithCd.has('global')

        // Track ordered run taint inside the script so `p = 'a.m'; run('mutate.m'); run(p);` fails closed!
        const sortedNestedRuns = scriptPrep.dynamic.runCalls
            .filter(r => r.scopeKey === 'global')
            .sort((a, b) =>
                a.range.start.line !== b.range.start.line
                    ? a.range.start.line - b.range.start.line
                    : a.range.start.character - b.range.start.character
            )
        const earlierNestedRuns: Array<{ afterPos: Position, injectedVars: ReadonlySet<string> }> = []

        visiting.add(scriptKey)
        for (const nestedRun of sortedNestedRuns) {
            let nestedTainted = false
            for (const pr of earlierNestedRuns) {
                if (isPositionAfter(nestedRun.range.start, pr.afterPos)) {
                    for (const rv of nestedRun.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            nestedTainted = true
                            break
                        }
                    }
                    if (nestedTainted) {
                        break
                    }
                }
            }
            if (nestedTainted) {
                visiting.delete(scriptKey)
                return {
                    ok: false,
                    reason: `Nested ${nestedRun.expression} inside "${scriptPrep.uri}" depends on a variable that may have been mutated by an earlier run(...) call.`
                }
            }

            const resolvedNested = await resolveRunTargetScriptKey(
                nestedRun,
                scriptPrep.uri,
                entryKeySet,
                deps,
                scriptCwd,
                scriptHasCd,
                true
            )
            if (resolvedNested.status === 'unresolved') {
                visiting.delete(scriptKey)
                return { ok: false, reason: resolvedNested.reason }
            }
            const nestedInfo = await collectTransitiveScriptInfo(resolvedNested.scriptKey, visiting)
            if (!nestedInfo.ok) {
                visiting.delete(scriptKey)
                return nestedInfo
            }
            const nestedInsideLoop = isPositionInsideLoop(
                scriptPrep.sourceIndex,
                scriptPrep.codeInfo.globalScopeInfo,
                nestedRun.range.start
            )
            earlierNestedRuns.push({
                afterPos: nestedInsideLoop ? Position.create(0, 0) : nestedRun.range.end,
                injectedVars: nestedInfo.vars
            })
            for (const v of nestedInfo.vars) {
                vars.add(v)
            }
            scripts.push(...nestedInfo.scripts)
        }
        visiting.delete(scriptKey)
        const result: SuccessfulTransitiveScriptInfo = { ok: true, vars, scripts }
        transitiveScriptInfoCache.set(scriptKey, result)
        return result
    }

    let needsActivePaths = false
    let needsMatlabCwd = false
    for (const prep of preparedByKey.values()) {
        if (!needsActivePaths && (prep.scopedRoot != null || prep.dynamic.stringDispatchCalls.some(c => c.testSelection != null) ||
            prep.setupRoot != null || prep.fixtureRoot != null || prep.visits.length > 0 ||
            prep.dynamic.pathMutations.some(pm => pm.kind === 'addpath' && pm.resolved))) {
            needsActivePaths = true
        }
        if (
            !needsMatlabCwd &&
            prep.dynamic.runCalls.some(rc =>
                rc.resolvedPath != null &&
                !rc.isAbsolutePath &&
                !BARE_SCRIPT_NAME_RE.test(rc.resolvedPath.trim())
            )
        ) {
            needsMatlabCwd = true
        }
    }
    const activePathDirs: readonly string[] | null = needsActivePaths
        ? (
                deps.activePathDirs ??
                (typeof deps.pathSynchronizer.getOrderedActivePaths === 'function'
                    ? await deps.pathSynchronizer.getOrderedActivePaths()
                    : null)
            )
        : null
    let matlabCwd: string | null = null
    if (needsMatlabCwd) {
        if (deps.matlabCwd !== undefined) {
            matlabCwd = deps.matlabCwd
        } else if (typeof deps.pathSynchronizer.getSynchronizedWorkingDirectory === 'function') {
            matlabCwd = await deps.pathSynchronizer.getSynchronizedWorkingDirectory()
        }
    }
    const folderInventoryCache = new Map()

    const buildPrepScopeHelpers = (prep: PreparedFile): {
        readonly scopeCtxByKey: Map<string, ScopedVisitContext> | undefined
        readonly scopeKeyByFnScope: Map<MatlabFunctionScopeInfo, string> | undefined
        readonly propagateUnresolvedTaintToParents: (scopeKey: string) => void
        readonly propagateInjectedVarsToParents: (scopeKey: string, injectedVars: ReadonlySet<string>) => void
    } => {
        const needsScopeLookup = prep.dynamic.evalCalls.length > 0 || prep.dynamic.runCalls.length > 0
        const scopeCtxByKey = needsScopeLookup
            ? new Map<string, ScopedVisitContext>(prep.ownedScopes.map(c => [c.scopeKey, c]))
            : undefined
        const scopeKeyByFnScope = needsScopeLookup
            ? new Map<MatlabFunctionScopeInfo, string>()
            : undefined
        if (scopeKeyByFnScope != null) {
            for (const c of prep.ownedScopes) {
                if (c.scope instanceof MatlabFunctionScopeInfo) {
                    scopeKeyByFnScope.set(c.scope, c.scopeKey)
                }
            }
        }
        const propagateUnresolvedTaintToParents = (scopeKey: string): void => {
            const ctx = scopeCtxByKey?.get(scopeKey)
            if (ctx == null || ctx.parentFunctionScopes.length === 0) {
                return
            }
            for (const parentScope of ctx.parentFunctionScopes) {
                const parentKey = scopeKeyByFnScope?.get(parentScope)
                if (parentKey != null) {
                    addUnresolvedRunOrEvalAfter(`${prep.key}|${parentKey}`, Position.create(0, 0))
                }
            }
        }
        const propagateInjectedVarsToParents = (scopeKey: string, injectedVars: ReadonlySet<string>): void => {
            const ctx = scopeCtxByKey?.get(scopeKey)
            if (ctx == null || ctx.parentFunctionScopes.length === 0) {
                return
            }
            for (const parentScope of ctx.parentFunctionScopes) {
                const parentKey = scopeKeyByFnScope?.get(parentScope)
                if (parentKey == null) {
                    continue
                }
                const parentScopeId = `${prep.key}|${parentKey}`
                const parentPersistents = prep.sourceIndex != null
                    ? parsePersistentDeclarations(prep.sourceIndex, parentScope)
                    : new Set<string>()
                for (const vName of injectedVars) {
                    const isSharedWithParent =
                        parentScope.variables.has(vName) ||
                        parentScope.inputArgs.has(vName) ||
                        parentScope.outputArgs.has(vName) ||
                        parentScope.globals.has(vName) ||
                        parentPersistents.has(vName)
                    if (!isSharedWithParent) {
                        continue
                    }
                    let parentInjections = scriptInjectedVarsAfterRunByScope.get(parentScopeId)
                    if (parentInjections == null) {
                        parentInjections = []
                        scriptInjectedVarsAfterRunByScope.set(parentScopeId, parentInjections)
                    }
                    parentInjections.push({ varName: vName, afterPos: Position.create(0, 0) })
                }
            }
        }
        return { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents, propagateInjectedVarsToParents }
    }

    const callerDynamicTaintedScripts = new Set<string>()
    const hasDirectLoadCall = (scope: MatlabFunctionScopeInfo | MatlabGlobalScopeInfo): boolean =>
        scope.functionOrUnboundReferences.has('load')

    // Pass 1 (Section 5b): run(...) resolution + bidirectional variable injection across ALL files
    // BEFORE Section 5a (`evalCalls`) so `scriptInjectedVarsAfterRunByScope` and
    // `callerInjectedVarsByScriptKey` are fully populated before inspecting any `evalc` site.
    for (const prep of preparedByKey.values()) {
        if (prep.dynamic.runCalls.length === 0) {
            continue
        }
        const fileUri = prep.uri
        const { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents, propagateInjectedVarsToParents } = buildPrepScopeHelpers(prep)

        const sortedRuns = [...prep.dynamic.runCalls].sort((a, b) =>
            a.range.start.line !== b.range.start.line
                ? a.range.start.line - b.range.start.line
                : a.range.start.character - b.range.start.character
        )
        for (const runCall of sortedRuns) {
            const scopeId = `${prep.key}|${runCall.scopeKey}`
            const runInsideLoop = isPositionInsideLoop(prep.sourceIndex, runCall.scope, runCall.range.start)
            const effectiveAfterPos = runInsideLoop ? Position.create(0, 0) : runCall.range.end

            // Check whether an earlier run(...) in this same scope could have mutated a variable used by this runCall
            const priorRuns = earlierRunStateByScope.get(scopeId) ?? []
            let taintedByEarlierRun = false
            for (const pr of priorRuns) {
                if (isPositionAfter(runCall.range.start, pr.afterPos)) {
                    if (pr.injectedVars === 'all') {
                        taintedByEarlierRun = true
                        break
                    }
                    for (const rv of runCall.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            taintedByEarlierRun = true
                            break
                        }
                    }
                }
            }
            if (taintedByEarlierRun) {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_argument_uncertain',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: `${runCall.expression} depends on a local variable that may have been mutated by an earlier run(...) call.`
                })
                continue
            }

            const startup = prep.sourceIndex != null && binding != null &&
                (deps.requestType === RequestType.References || deps.requestType === RequestType.RenameSymbol) &&
                prep.dynamic.evalCalls.length === 0 && prep.dynamic.cdCalls.length === 0
                ? boundStartup(prep.sourceIndex, fileUri, runCall, process.env.MATLAB_LSP_BATCH_INPUTS, prep.shadowedPathBuiltins)
                : null
            if (startup?.independent === true && !entryKeySet.has(canonicalFileKey(startup.file)) && binding != null &&
                await independentStartup(startup.file, target.kind === 'test_method' ? [binding.name, target.name] : binding.name)) continue
            const resolved = await resolveRunTargetScriptKey(
                startup == null ? runCall : { ...runCall, resolvedPath: startup.file, isAbsolutePath: true, unresolvedReason: undefined },
                fileUri,
                entryKeySet,
                deps,
                matlabCwd,
                prep.dynamic.scopesWithCd.has(runCall.scopeKey)
            )
            if (resolved.status === 'unresolved') {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_target_unresolved',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: resolved.reason
                })
                continue
            }

            // Emit reference to script file if the target itself IS that file
            const targetDefKey = isStaticMethodTarget(target)
                ? target.canonicalClassDefKey
                : target.canonicalDefKey
            if (target.kind !== 'test_method' && resolved.scriptKey === targetDefKey) {
                occurrences.record({
                    location: Location.create(fileUri, runCall.argRange),
                    role: 'run_script',
                    expression: runCall.expression
                })
            }

            const scriptInfoRes = await collectTransitiveScriptInfo(resolved.scriptKey, new Set())
            if (!scriptInfoRes.ok) {
                addEarlierRunState(scopeId, effectiveAfterPos, 'all')
                addUnresolvedRunOrEvalAfter(scopeId, effectiveAfterPos)
                propagateUnresolvedTaintToParents(runCall.scopeKey)
                unresolvedCandidates.push({
                    causeCode: 'script_effects_unverified',
                    uri: fileUri,
                    range: runCall.range,
                    expression: runCall.expression,
                    reason: scriptInfoRes.reason
                })
                continue
            }

            const scriptVars = scriptInfoRes.vars
            addEarlierRunState(scopeId, effectiveAfterPos, scriptVars)
            propagateInjectedVarsToParents(runCall.scopeKey, scriptVars)

            // Record script -> caller injected variables (suppressing false-positive attribution after runCall
            // AND invalidating typed-receiver facts for injected variables)
            const callerCtx = scopeCtxByKey?.get(runCall.scopeKey)
            const callerImports = callerCtx?.importTable.getScopeImports() ?? EMPTY_SCOPE_IMPORT_TABLE.getScopeImports()
            const callerTargetLeadingNames = getTargetLeadingNames(callerImports)

            let scopeInjections = scriptInjectedVarsAfterRunByScope.get(scopeId)
            if (scopeInjections == null) {
                scopeInjections = []
                scriptInjectedVarsAfterRunByScope.set(scopeId, scopeInjections)
            }
            for (const vName of scriptVars) {
                scopeInjections.push({ varName: vName, afterPos: effectiveAfterPos })
                if (callerTargetLeadingNames.has(vName)) {
                    unresolvedCandidates.push({
                        causeCode: 'script_variable_conflict',
                        uri: fileUri,
                        range: runCall.range,
                        expression: runCall.expression,
                        reason: `Resolved ${runCall.expression} injects variable "${vName}" which collides with target "${targetDisplayName}".`
                    })
                }
            }

            // Record caller -> script injected variables using bindings available at the run point
            // (including variables injected by earlier run(...) calls in this or enclosing scopes),
            // and track caller dynamic taint (eval/load/unresolved-run) for Pass 2 evalc dismissal.
            const callerVarsAtRun = new Set<string>(
                collectCallerVariablesAtRunPoint(
                    runCall.scope,
                    runCall.range.start,
                    prep.sourceIndex,
                    callerCtx?.parentFunctionScopes ?? [],
                    runInsideLoop
                )
            )
            let callerDynamicallyTaintedBeforeRun =
                (runCall.scope instanceof MatlabGlobalScopeInfo && callerDynamicTaintedScripts.has(prep.key)) ||
                [runCall.scope, ...(callerCtx?.parentFunctionScopes ?? [])].some(hasDirectLoadCall)
            const callerParentKeys = new Set<string>(
                (callerCtx?.parentFunctionScopes ?? [])
                    .map(ps => scopeKeyByFnScope?.get(ps))
                    .filter((k): k is string => k != null)
            )
            for (const pr of priorRuns) {
                if (!runInsideLoop && !isPositionAfter(runCall.range.start, pr.afterPos)) {
                    continue
                }
                if (pr.injectedVars === 'all') {
                    callerDynamicallyTaintedBeforeRun = true
                } else {
                    for (const v of pr.injectedVars) {
                        callerVarsAtRun.add(v)
                    }
                }
            }
            for (const parentKey of callerParentKeys) {
                for (const pr of earlierRunStateByScope.get(`${prep.key}|${parentKey}`) ?? []) {
                    if (pr.injectedVars === 'all') {
                        callerDynamicallyTaintedBeforeRun = true
                    } else {
                        for (const v of pr.injectedVars) {
                            callerVarsAtRun.add(v)
                        }
                    }
                }
            }
            if (!callerDynamicallyTaintedBeforeRun && prep.dynamic.evalCalls.length > 0) {
                callerDynamicallyTaintedBeforeRun = prep.dynamic.evalCalls.some(ec =>
                    callerParentKeys.has(ec.scopeKey) ||
                    (
                        ec.scopeKey === runCall.scopeKey &&
                        (
                            runInsideLoop ||
                            isPositionAfter(runCall.range.start, ec.range.start) ||
                            isPositionInsideLoop(prep.sourceIndex, ec.scope, ec.range.start)
                        )
                    )
                )
            }
            for (const executedScript of scriptInfoRes.scripts) {
                if (callerDynamicallyTaintedBeforeRun) {
                    callerDynamicTaintedScripts.add(executedScript.key)
                }
                let scriptCallerSet = callerInjectedVarsByScriptKey.get(executedScript.key)
                if (scriptCallerSet == null) {
                    scriptCallerSet = new Set<string>()
                    callerInjectedVarsByScriptKey.set(executedScript.key, scriptCallerSet)
                }
                const scriptImports = executedScript.importTable.getScopeImports()
                const scriptTargetLeadingNames = getTargetLeadingNames(scriptImports)
                for (const cVar of callerVarsAtRun) {
                    scriptCallerSet.add(cVar)
                    if (
                        scriptTargetLeadingNames.has(cVar) &&
                        (scriptImports.isAmbiguous || executedScript.referencedLeadingNames.has(cVar))
                    ) {
                        unresolvedCandidates.push({
                            causeCode: 'caller_variable_conflict',
                            uri: fileUri,
                            range: runCall.range,
                            expression: runCall.expression,
                            reason: `Caller of ${runCall.expression} defines local variable "${cVar}" which collides with target "${targetDisplayName}" inside "${executedScript.uri}".`
                        })
                    }
                }
            }
        }
    }

    // Pass 2 (Sections 5a, 5a2, 5c): evalCalls, cdCalls, and pathMutations across all files
    for (const prep of preparedByKey.values()) {
        const fileUri = prep.uri
        const { scopeCtxByKey, scopeKeyByFnScope, propagateUnresolvedTaintToParents } = buildPrepScopeHelpers(prep)

        // 5a0. In standalone scripts, `clear`/`clearvars` can dynamically unshadow a previously assigned
        // variable so subsequent bare calls resolve to a workspace target instead of the variable.
        if (
            prep.codeInfo.globalScopeInfo.functionOrUnboundReferences.has('clear') ||
            prep.codeInfo.globalScopeInfo.functionOrUnboundReferences.has('clearvars')
        ) {
            const globalScope = prep.codeInfo.globalScopeInfo
            const globalCtx = scopeCtxByKey?.get('global')
            const globalLeads = getTargetLeadingNames(
                globalCtx?.importTable.getScopeImports() ?? EMPTY_SCOPE_IMPORT_TABLE.getScopeImports()
            )
            for (const lead of globalLeads) {
                const varInfo = globalScope.variables.get(lead)
                if (varInfo == null) {
                    continue
                }
                const refSite = varInfo.references[0]?.range ?? globalScope.functionOrUnboundReferences.get(lead)?.references[0]?.range
                if (refSite != null) {
                    unresolvedCandidates.push({
                        causeCode: 'dynamic_dispatch',
                        uri: fileUri,
                        range: refSite,
                        expression: lead,
                        reason: `Script "${fileUri}" invokes clear/clearvars and also binds variable "${lead}", which may unshadow "${lead}" to resolve to target "${targetDisplayName}".`
                    })
                }
            }
        }

        // 5a. Preserve variable taint even for calls proven disjoint from this function.
        const sortedEvals = [...prep.dynamic.evalCalls].sort((a, b) =>
            a.range.start.line !== b.range.start.line
                ? a.range.start.line - b.range.start.line
                : a.range.start.character - b.range.start.character
        )
        for (const evalCall of sortedEvals) {
            const evalScopeId = `${prep.key}|${evalCall.scopeKey}`
            const evalInsideLoop = isPositionInsideLoop(prep.sourceIndex, evalCall.scope, evalCall.range.start)
            addUnresolvedRunOrEvalAfter(evalScopeId, evalInsideLoop ? Position.create(0, 0) : evalCall.range.end)
            propagateUnresolvedTaintToParents(evalCall.scopeKey)
            if (binding != null && evalCall.kind === 'evalc' && evalCall.isDirect) {
                const evalScopeCtx = scopeCtxByKey?.get(evalCall.scopeKey)
                const enclosingParentKeys = new Set<string>(
                    (evalScopeCtx?.parentFunctionScopes ?? [])
                        .map(ps => scopeKeyByFnScope?.get(ps))
                        .filter((k): k is string => k != null)
                )
                const isRelatedScope = (otherScopeKey: string): boolean => {
                    if (otherScopeKey === evalCall.scopeKey || enclosingParentKeys.has(otherScopeKey)) {
                        return true
                    }
                    const otherCtx = scopeCtxByKey?.get(otherScopeKey)
                    return evalCall.scope instanceof MatlabFunctionScopeInfo &&
                        otherCtx?.parentFunctionScopes.includes(evalCall.scope) === true
                }
                const scopeHasRun = prep.dynamic.runCalls.some(rc => isRelatedScope(rc.scopeKey))
                const scopeHasLoad = prep.ownedScopes.some(sc => isRelatedScope(sc.scopeKey) && hasDirectLoadCall(sc.scope))
                const scriptCallerTainted = evalCall.scope instanceof MatlabGlobalScopeInfo && callerDynamicTaintedScripts.has(prep.key)
                const hasPriorOrLoopEval = sortedEvals.some(other =>
                    other !== evalCall &&
                    isRelatedScope(other.scopeKey) &&
                    (
                        other.scopeKey !== evalCall.scopeKey ||
                        isPositionAfter(evalCall.range.start, other.range.start) ||
                        isPositionInsideLoop(prep.sourceIndex, other.scope, other.range.start)
                    )
                )
                const evalEnvTainted = scopeHasRun || scopeHasLoad || scriptCallerTainted || hasPriorOrLoopEval
                const enclosingScopes: Array<MatlabFunctionScopeInfo | MatlabGlobalScopeInfo> = [
                    ...(evalScopeCtx?.parentFunctionScopes ?? []),
                    evalCall.scope
                ]
                const evalSourceIndex = prep.sourceIndex
                const rawHandler = evalSourceIndex == null || evalEnvTainted
                    ? null
                    : capturedErrorHandler(evalSourceIndex, evalCall)
                const handler = rawHandler != null && (
                    evalSourceIndex == null ||
                    !enclosingScopes.some(s =>
                        s instanceof MatlabFunctionScopeInfo &&
                        parsePersistentDeclarations(evalSourceIndex, s).has(rawHandler.name)
                    )
                )
                    ? rawHandler
                    : null
                const evalImports = evalScopeCtx?.importTable.getDynamicImportsBefore(evalCall.range.start, evalInsideLoop)
                const guardedEvalMemberName = target.kind === 'test_method'
                    ? target.name
                    : (isStaticMethodTarget(target) ? target.memberName : null)
                const evalGuardNames = new Set<string>()
                // Guard only leaf symbol/class/member names and exact-target import aliases—never ancestor
                // package prefixes such as `aa` in `aa.scenario.compile`, which would falsely block sibling
                // same-package calls like `evalc('aa.generateGroupBatch(...)')` from being resolved and proved
                // disjoint by PathResolver below.
                if (binding.name.length > 0) {
                    evalGuardNames.add(binding.name)
                }
                if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                    evalGuardNames.add(guardedEvalMemberName)
                }
                const targetQualifiedNames = new Set<string>([binding.qualifiedName, targetDisplayName])
                for (const clsDesc of staticMatchClasses) {
                    if (clsDesc.className.length > 0) evalGuardNames.add(clsDesc.className)
                    targetQualifiedNames.add(clsDesc.qualifiedClassName)
                    if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                        targetQualifiedNames.add(`${clsDesc.qualifiedClassName}.${guardedEvalMemberName}`)
                    }
                }
                for (const extDesc of externalStaticMatchClasses) {
                    if (extDesc.className.length > 0) evalGuardNames.add(extDesc.className)
                    targetQualifiedNames.add(extDesc.qualifiedClassName)
                    if (guardedEvalMemberName != null && guardedEvalMemberName.length > 0) {
                        targetQualifiedNames.add(`${extDesc.qualifiedClassName}.${guardedEvalMemberName}`)
                    }
                }
                if (evalImports != null) {
                    for (const [alias, exactQualified] of evalImports.exactByAlias.entries()) {
                        if (alias.length > 0 && targetQualifiedNames.has(exactQualified)) {
                            evalGuardNames.add(alias)
                        }
                    }
                }
                const mentionsTargetSensitiveName = Array.from(evalGuardNames).some(name =>
                    new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(evalCall.expression)
                )
                const directCallee = handler == null && !evalEnvTainted
                    ? (mentionsTargetSensitiveName
                            ? null
                            : capturedDirectCall(evalCall.expression, evalGuardNames))
                    : null
                const directLead = directCallee?.split('.')[0]
                const injectedBeforeEval = directLead != null && (
                    scriptInjectedVarsAfterRunByScope.get(evalScopeId)?.some(
                        item => item.varName === directLead && isPositionAfter(evalCall.range.start, item.afterPos)
                    ) === true ||
                    Array.from(enclosingParentKeys).some(parentKey =>
                        scriptInjectedVarsAfterRunByScope.get(`${prep.key}|${parentKey}`)?.some(
                            item => item.varName === directLead
                        ) === true
                    ) ||
                    (evalCall.scope instanceof MatlabGlobalScopeInfo &&
                        callerInjectedVarsByScriptKey.get(prep.key)?.has(directLead) === true)
                )
                const directShadowed = directCallee != null && directLead != null && (
                    injectedBeforeEval ||
                    enclosingScopes.some(s =>
                        s.variables.has(directLead) ||
                        s.globals.has(directLead) ||
                        s.functionScopes.has(directLead) ||
                        (s instanceof MatlabFunctionScopeInfo && (
                            s.inputArgs.has(directLead) ||
                            s.outputArgs.has(directLead) ||
                            (prep.sourceIndex != null && parsePersistentDeclarations(prep.sourceIndex, s).has(directLead))
                        ))
                    ) ||
                    (!directCallee.includes('.') && (
                        prep.codeInfo.globalScopeInfo.functionScopes.has(directCallee) ||
                        prep.codeInfo.associatedClassInfo?.functionScopes.has(directCallee) === true
                    ))
                )
                const candidateCallee = handler?.name ?? (directShadowed ? null : directCallee)
                const candidateLead = candidateCallee != null
                    ? (candidateCallee.includes('.') ? candidateCallee.slice(0, candidateCallee.indexOf('.')) : candidateCallee)
                    : ''
                const evalImportAmbiguous = evalImports != null && (
                    evalImports.hasGlobalAmbiguity === true ||
                    (evalImports.ambiguousAliases?.has(candidateLead) === true) ||
                    (evalImports.hasGlobalAmbiguity === undefined && evalImports.isAmbiguous)
                )
                if (candidateCallee != null && !evalImportAmbiguous) {
                    const dotIdx = candidateCallee.indexOf('.')
                    const lead = dotIdx >= 0 ? candidateCallee.slice(0, dotIdx) : candidateCallee
                    const tail = dotIdx >= 0 ? candidateCallee.slice(dotIdx) : ''
                    const exactImported = evalImports?.exactByAlias.get(lead)
                    let result: Awaited<ReturnType<typeof resolveExpressionFileOnly>> | null = null
                    let resolvedExpr: string = candidateCallee
                    if (exactImported != null) {
                        const expr = `${exactImported}${tail}`
                        const res = await resolveExpressionFileOnly(expr, fileUri, evalCall.scopeKey, deps.pathResolver)
                        if (res.status === 'error') {
                            throw new ResponseError(
                                ErrorCodes.InternalError,
                                `PathResolver failed while verifying "${expr}" from "${fileUri}": ${res.message}`
                            )
                        }
                        if (res.status === 'resolved') {
                            result = res
                            resolvedExpr = expr
                        }
                    } else {
                        // Resolve ALL active wildcard prefixes to detect multi-wildcard ambiguity
                        const wildcardMatches = new Map<string, { res: Extract<Awaited<ReturnType<typeof resolveExpressionFileOnly>>, { status: 'resolved' }>, expr: string }>()
                        for (const prefix of evalImports?.wildcardPrefixes ?? []) {
                            const expr = `${prefix}.${candidateCallee}`
                            const res = await resolveExpressionFileOnly(expr, fileUri, evalCall.scopeKey, deps.pathResolver)
                            if (res.status === 'error') {
                                throw new ResponseError(
                                    ErrorCodes.InternalError,
                                    `PathResolver failed while verifying "${expr}" from "${fileUri}": ${res.message}`
                                )
                            }
                            if (res.status === 'resolved') {
                                wildcardMatches.set(res.canonicalKey, { res, expr })
                            }
                        }
                        if (wildcardMatches.size === 1) {
                            const only = Array.from(wildcardMatches.values())[0]
                            if (only != null) {
                                result = only.res
                                resolvedExpr = only.expr
                            }
                        } else if (wildcardMatches.size === 0) {
                            const res = await resolveExpressionFileOnly(candidateCallee, fileUri, evalCall.scopeKey, deps.pathResolver)
                            if (res.status === 'error') {
                                throw new ResponseError(
                                    ErrorCodes.InternalError,
                                    `PathResolver failed while verifying "${candidateCallee}" from "${fileUri}": ${res.message}`
                                )
                            }
                            if (res.status === 'resolved') {
                                result = res
                                resolvedExpr = candidateCallee
                            }
                        }
                        // wildcardMatches.size > 1 -> ambiguous multi-wildcard import; leave result = null
                    }
                    // The callback invocation shares its only editable site with the handle definition.
                    // Keep the invocation unresolved until the usual scan proves that exact binding.
                    if (handler != null && target.kind === 'public_function' && handler.name === target.name &&
                        result?.status === 'resolved' && result.canonicalKey === target.canonicalDefKey) {
                        const key = referenceLocationKey(Location.create(fileUri, handler.range))
                        const group = capturedInvocations.get(key) ?? []
                        group.push({
                            causeCode: 'dynamic_dispatch',
                            uri: fileUri,
                            range: evalCall.range,
                            expression: evalCall.expression,
                            reason: 'The captured callback has no confirmed reference at its definition.'
                        })
                        capturedInvocations.set(key, group)
                        continue
                    }
                    const matchesGuardedMemberName = guardedEvalMemberName != null &&
                        candidateCallee.toLowerCase() === guardedEvalMemberName.toLowerCase()
                    if (!matchesGuardedMemberName && result?.status === 'resolved' && result.canonicalKey !== binding.canonicalDefKey) {
                        const fn = preparedByKey.get(result.canonicalKey)?.codeInfo.globalScopeInfo.functionScopes.get(resolvedExpr.split('.').pop() ?? resolvedExpr)
                        if (fn?.isPublic === true && !fn.isMethod) continue
                    }
                }
            }
            unresolvedCandidates.push({
                causeCode: 'dynamic_dispatch',
                uri: fileUri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} cannot be statically verified as complete.`
            })
        }

        // 5a2. A restored visit cannot change this binding when it has no
        // competing name and the original provider remains on the path.
        const verifiedCd = new Set<typeof prep.dynamic.cdCalls[number]>()
        if ((prep.visits.length > 0 || prep.fixtureRoot != null) && binding != null) {
            const parts = binding.qualifiedName.split('.')
            const relative = path.join(...parts.slice(0, -1).map(name => '+' + name), binding.name + '.m')
            const available = target.kind === 'test_method' ||
                isInPrivateFolder(binding.defUri) ||
                activePathDirs?.some(dir => canonicalFileKey(path.join(dir, relative)) === binding.canonicalDefKey) === true
            const extraSensitiveNamesLower = new Set<string>()
            if (target.kind === 'test_method') {
                extraSensitiveNamesLower.add(target.name.toLowerCase())
            } else if (isStaticMethodTarget(target)) {
                extraSensitiveNamesLower.add(target.memberName.toLowerCase())
                for (const clsDesc of staticMatchClasses) {
                    for (const seg of clsDesc.qualifiedClassName.split('.')) {
                        extraSensitiveNamesLower.add(seg.toLowerCase())
                    }
                }
            }
            if (available && prep.fixtureRoot != null) {
                const inventory = await collectFolderSymbolInventory(prep.fixtureRoot, folderInventoryCache)
                if (inventory != null) {
                    const partsClean = target.kind === 'test_method' || isStaticMethodTarget(target)
                        ? parts.every(part => !inventory.packageNames.has(part.toLowerCase()) && !inventory.nonPackageSymbols.has(part.toLowerCase()))
                        : (!inventory.packageNames.has(parts[0].toLowerCase()) && !inventory.nonPackageSymbols.has(parts[0].toLowerCase()))
                    const extrasClean = Array.from(extraSensitiveNamesLower).every(
                        name => !inventory.nonPackageSymbols.has(name) && !inventory.packageNames.has(name)
                    )
                    if (partsClean && extrasClean) {
                        for (const call of prep.dynamic.cdCalls) verifiedCd.add(call)
                    }
                }
            }
            for (const visit of prep.visits) {
                if (!available) break
                const anchor = await resolveExpressionFileOnly(visit.anchor, fileUri, visit.enter.scopeKey, deps.pathResolver)
                if (anchor.status !== 'resolved' || !entryKeySet.has(anchor.canonicalKey)) continue
                const dir = path.join(path.dirname(anchor.fsPath), 'private')
                const inventory = await collectFolderSymbolInventory(dir, folderInventoryCache)
                if (inventory == null || parts.some(part => inventory.nonPackageSymbols.has(part.toLowerCase()) ||
                    inventory.packageNames.has(part.toLowerCase())) ||
                    Array.from(extraSensitiveNamesLower).some(
                        name => inventory.nonPackageSymbols.has(name) || inventory.packageNames.has(name)
                    )) continue
                verifiedCd.add(visit.enter)
                verifiedCd.add(visit.restore)
            }
        }
        for (const cdCall of prep.dynamic.cdCalls) {
            if (verifiedCd.has(cdCall)) continue
            unresolvedCandidates.push({
                causeCode: 'unverified_reference',
                uri: fileUri,
                range: cdCall.range,
                expression: cdCall.expression,
                reason: `Working-directory mutation via ${cdCall.expression} can change MATLAB symbol resolution and cannot be statically verified as complete.`
            })
        }

        // 5c. Path mutations (`rmpath`, mutating `path(...)`, `addpath`)
        // Check the temporary directory against the queried package, including
        // shadows of the builtins used to save and restore the search path.
        const safeFolder = async (folder: string): Promise<boolean> => {
            if (activePathDirs == null) return false
            if (target.kind === 'test_method') {
                const parts = target.qualifiedClassName.split('.')
                const inventory = await collectFolderSymbolInventory(folder, folderInventoryCache)
                return inventory != null && [...parts.map(p => p.toLowerCase()), target.name.toLowerCase(), 'path', 'oncleanup', 'addpath', 'runtests'].every(name =>
                    !inventory.packageNames.has(name) && !inventory.nonPackageSymbols.has(name))
            }
            if (target.kind !== 'public_function' || target.packageName.length === 0) return false
            const parts = target.qualifiedName.split('.')
            const relative = path.join(...parts.slice(0, -1).map(p => '+' + p), target.name + '.m')
            if (!activePathDirs.some(dir => canonicalFileKey(path.join(dir, relative)) === target.canonicalDefKey)) return false
            const inventory = await collectFolderSymbolInventory(folder, folderInventoryCache)
            return inventory != null && [parts[0].toLowerCase(), 'path', 'oncleanup', 'addpath', 'runtests'].every(name =>
                !inventory.packageNames.has(name) && !inventory.nonPackageSymbols.has(name))
        }
        const scopedAddition = prep.scopedRoot != null && await safeFolder(prep.scopedRoot)
        const testRootVerified = prep.setupRoot != null && target.kind === 'public_function' &&
            target.packageName.length > 0 && activePathDirs != null &&
            await verifyTestPackageRoot(prep.setupRoot, target, entryKeySet, activePathDirs)
        for (const pm of prep.dynamic.pathMutations) {
            if (testRootVerified || prep.restoresPath || scopedAddition) continue
            if (pm.kind !== 'addpath') {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: pm.reason
                })
                continue
            }
            if (!pm.resolved) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: pm.reason
                })
                continue
            }
            // Verify none of addpath's referenced local variables were tainted by an earlier run(...) in this scope
            const scopeId = `${prep.key}|${pm.scopeKey}`
            const priorRuns = earlierRunStateByScope.get(scopeId) ?? []
            let tainted = false
            for (const pr of priorRuns) {
                if (isPositionAfter(pm.range.start, pr.afterPos)) {
                    if (pr.injectedVars === 'all') {
                        tainted = true
                        break
                    }
                    for (const rv of pm.referencedVars) {
                        if (pr.injectedVars.has(rv)) {
                            tainted = true
                            break
                        }
                    }
                }
            }
            if (tainted) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: `${pm.expression} depends on a variable that may have been mutated by an earlier run(...) call.`
                })
                continue
            }

            const verification = await verifyAddpathMutation(pm.dirs, pm.mode, activePathDirs, folderInventoryCache)
            if (!verification.safe) {
                unresolvedCandidates.push({
                    causeCode: 'unverified_reference',
                    uri: fileUri,
                    range: pm.range,
                    expression: pm.expression,
                    reason: verification.reason ?? `addpath call "${pm.expression}" could alter MATLAB search path resolution.`
                })
            }
        }

        // 5d. feval / str2func / runtests (test_method handles stringDispatchCalls in Phase 3)
        if (target.kind !== 'test_method') {
            for (const call of prep.dynamic.stringDispatchCalls) {
                const tests = call.testSelection
                if (tests != null && prep.dynamic.runCalls.length === 0 && prep.dynamic.evalCalls.length === 0 &&
                    await safeFolder(tests.path.endsWith('.m') ? path.dirname(tests.path) : tests.path) &&
                    await indexedTestSelection(tests, preparedByKey)) continue
                buildStringDispatchCandidates(
                    call,
                    prep,
                    target,
                    staticMatchClasses,
                    externalStaticMatchClasses,
                    allCandidates,
                    unresolvedCandidates
                )
            }
        }
    }

    const runSuppression: RunBindingSuppressionContext = {
        scriptInjectedVarsAfterRunByScope,
        callerInjectedVarsByScriptKey,
        unresolvedRunOrEvalAfterByScope
    }

    if (target.kind === 'test_method') {
        await scanTestMethodFiles(
            target,
            preparedByKey,
            deps,
            runSuppression,
            {
                resolveLocalBinding: findLocalFunctionOrMethodBinding,
                hasNestedWrite: hasDescendantNestedWriteToVar,
                hasSingleWholeVarDef: hasSingleWholeVarDefinition,
                isGuaranteedReceiver: isGuaranteedClassInstanceReceiver,
                hasTrailingAt: hasTrailingAtOperator,
                inspectChainedAccess: inspectChainedOrDynamicReceiverAccess
            },
            occurrences,
            unresolvedCandidates,
            extraFailedFiles
        )
        return { occurrences, unresolvedCandidates, extraFailedFiles }
    }

    // Phase 3: Run Passes 1, 2, 3, 4 & variable-receiver checks across all prepared files
    const receiverResolutionDeps: ClassNameResolutionDeps = {
        fileInfoIndex: deps.fileInfoIndex,
        trackedView: deps.trackedView,
        pathResolver: deps.pathResolver,
        documentManager: deps.documentManager,
        externalMetadataProvider: deps.externalMetadataProvider,
        pathEpoch: deps.pathSynchronizer.getPathEpoch(),
        isUriInWorkspace: (targetUri: string): boolean => preparedByKey.has(canonicalFileKey(targetUri)),
        inheritNestedImports,
        requireSingleParamForSelfReceiver: true
    }
    for (const prep of preparedByKey.values()) {
        deps.trackedView?.getEntry(prep.uri)
        const { candidates, unresolved } = await collectCandidatesForFile(
            prep,
            target,
            runSuppression,
            staticMatchClasses,
            externalStaticMatchClasses,
            staticInheritance,
            receiverResolutionDeps
        )
        allCandidates.push(...candidates)
        unresolvedCandidates.push(...unresolved)
    }

    const recordMatchedCandidate = (candidate: CandidateToVerify): void => {
        const location = Location.create(candidate.uri, candidate.range)
        const role = candidate.matchSource ?? 'identifier'
        if (capturedInvocations.size > 0 && role === 'identifier' && candidate.ambiguousReason == null) {
            capturedInvocations.delete(referenceLocationKey(location))
        }
        occurrences.record(
            role === 'string_dispatch' || role === 'run_script'
                ? { location, role, expression: candidate.rawExpression }
                : { location, role }
        )
    }

    for (const candidate of allCandidates) {
        if (candidate.directSameFileMatch) {
            if (candidate.ambiguousReason != null) {
                if (candidate.includeMatchWhenAmbiguous) {
                    recordMatchedCandidate(candidate)
                }
                unresolvedCandidates.push({
                    causeCode: 'ambiguous_reference',
                    uri: candidate.uri,
                    range: candidate.range,
                    expression: candidate.rawExpression,
                    reason: candidate.ambiguousReason
                })
                continue
            }
            recordMatchedCandidate(candidate)
            continue
        }

        let resolvedToOther = false
        let resolvedToTarget = false

        for (const expr of candidate.resolveExpressions) {
            const helper = target.kind === 'public_function' && expr === target.name
                ? indexedPrivateFunction(expr, candidate.uri, deps)
                : undefined
            if (helper != null) {
                resolvedToTarget = canonicalFileKey(helper.info.uri) === candidate.expectedTargetKey
                resolvedToOther = !resolvedToTarget
                break
            }
            const res = await resolveExpressionFileOnly(expr, candidate.uri, candidate.scopeKey, deps.pathResolver)
            if (res.status === 'error') {
                throw new ResponseError(
                    ErrorCodes.InternalError,
                    `PathResolver failed while verifying "${expr}" from "${candidate.uri}": ${res.message}`
                )
            }
            if (res.status === 'resolved') {
                if (res.canonicalKey === candidate.expectedTargetKey) {
                    resolvedToTarget = true
                } else {
                    resolvedToOther = true
                }
                break
            }
            // If 'not_found' or 'directory', try the next import-expanded or fallback expression
        }

        if (resolvedToTarget) {
            if (candidate.ambiguousReason != null) {
                if (candidate.includeMatchWhenAmbiguous) {
                    recordMatchedCandidate(candidate)
                }
                unresolvedCandidates.push({
                    causeCode: 'ambiguous_reference',
                    uri: candidate.uri,
                    range: candidate.range,
                    expression: candidate.rawExpression,
                    reason: candidate.ambiguousReason
                })
            } else {
                recordMatchedCandidate(candidate)
            }
        } else if (!resolvedToOther) {
            // Structurally plausible candidate failed to resolve via PathResolver (not proven shadowed
            // or resolved to another target) -> downgrade completeness to 'partial'
            unresolvedCandidates.push({
                causeCode: candidate.ambiguousReason != null ? 'ambiguous_reference' : 'unverified_reference',
                uri: candidate.uri,
                range: candidate.range,
                expression: candidate.rawExpression,
                reason: candidate.ambiguousReason ??
                    `Candidate "${candidate.rawExpression}" could not be resolved on the MATLAB path.`
            })
        }
    }

    for (const pending of capturedInvocations.values()) unresolvedCandidates.push(...pending)
    return { occurrences, unresolvedCandidates, extraFailedFiles }
}

// ============================================================================
// Snapshot Consistency & Main Cross-File Orchestrator
// ============================================================================

function analyzedReferences (
    symbolScope: ReferenceSymbolScope,
    failedFiles: string[],
    skippedFiles: string[],
    unresolvedCandidates: UnresolvedCandidateInfo[],
    discoveryError?: string
): ReferenceCoverage {
    const partial = discoveryError != null || failedFiles.length > 0 || skippedFiles.length > 0 || unresolvedCandidates.length > 0
    return {
        symbolScope,
        status: partial ? 'partial' : 'complete',
        ...(discoveryError != null ? { discoveryError } : {}),
        ...(failedFiles.length > 0 ? { failedFiles } : {}),
        ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
        ...(unresolvedCandidates.length > 0 ? { unresolvedCandidates } : {})
    }
}

/** Format the reason for standard editor diagnostics and mutation refusals. */
export function partialReferenceReason (coverage: ReferenceCoverage): string {
    const { failedFiles = [], skippedFiles = [], unresolvedCandidates = [], discoveryError } = coverage
    const parts: string[] = []
    if (failedFiles.length > 0) {
        parts.push(`${failedFiles.length} file(s) failed to index`)
    }
    if (skippedFiles.length > 0) {
        parts.push(`${skippedFiles.length} file(s) skipped due to maxFileSizeForAnalysis`)
    }
    if (unresolvedCandidates.length > 0) {
        parts.push(`${unresolvedCandidates.length} candidate reference(s) unresolved or ambiguous`)
    }
    if (discoveryError != null && discoveryError.length > 0) {
        parts.push(discoveryError)
    }
    return parts.length > 0
        ? `Reference search is partial: ${parts.join('; ')}.`
        : 'Reference search is partial.'
}

function collectLocalFileDynamicDispatch (
    canonicalUri: string,
    position: Position,
    target: Extract<TargetDescriptor, { kind: 'local_file' }>,
    deps: CrossFileReferencesDependencies,
    occurrences: ReferenceOccurrenceCollector,
    workspaceKeysToCheckCaller?: ReadonlySet<string>
): { extraUnresolved: UnresolvedCandidateInfo[] } {
    const extraUnresolved: UnresolvedCandidateInfo[] = []
    const entry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
    if (entry == null || codeInfo == null) {
        return { extraUnresolved }
    }

    const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
    const inheritNestedImports = deps.inheritNestedImports !== false
    const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
    const fileFsPath = tryGetNormalizedFsPath(entry.uri) ?? ''
    const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)
    const enclosingCtx = findEnclosingScopeContext(ownedScopes, position)

    const isVariableTarget =
        target.localSubtype === 'function_local_var' ||
        target.localSubtype === 'nested_shared_var' ||
        target.localSubtype === 'persistent_var'

    // Determine which scopes in this file can interact with the target symbol
    const relevantScopeKeys = new Set<string>()
    if (isVariableTarget && enclosingCtx.scope instanceof MatlabFunctionScopeInfo) {
        // Find the owning function scope for this variable (walking up for nested_shared_var)
        let ownerScope: MatlabFunctionScopeInfo = enclosingCtx.scope
        if (target.symbolName != null) {
            for (
                let cur: FunctionParentScope = enclosingCtx.scope;
                cur instanceof MatlabFunctionScopeInfo;
                cur = cur.parentScope
            ) {
                if (cur.inputArgs.has(target.symbolName) || cur.outputArgs.has(target.symbolName)) {
                    ownerScope = cur
                    break
                }
                const hasDef = (cur.variables.get(target.symbolName)?.definitions.length ?? 0) > 0
                const isPers = sourceIndex != null && parsePersistentDeclarations(sourceIndex, cur).has(target.symbolName)
                if (hasDef || isPers) {
                    ownerScope = cur
                    if (isPers) {
                        break
                    }
                } else if (cur.variables.has(target.symbolName)) {
                    ownerScope = cur
                }
            }
        }
        // Include ownerScope and all nested descendants inside ownerScope
        for (const ctx of ownedScopes) {
            if (ctx.scope === ownerScope || ctx.parentFunctionScopes.includes(ownerScope)) {
                relevantScopeKeys.add(ctx.scopeKey)
            }
        }
    } else if (target.localSubtype === 'nested_function') {
        // Nested function can be invoked from its declaring parent scope and any descendant of that parent
        const declPos = target.localDeclarations[0]?.range.start ?? position
        const declCtx = findEnclosingScopeContext(ownedScopes, declPos)
        const declScope = declCtx.scope instanceof MatlabFunctionScopeInfo
            ? declCtx.scope
            : (enclosingCtx.scope instanceof MatlabFunctionScopeInfo ? enclosingCtx.scope : null)
        if (declScope != null) {
            const container = declScope.parentScope instanceof MatlabFunctionScopeInfo
                ? declScope.parentScope
                : declScope
            for (const ctx of ownedScopes) {
                if (ctx.scope === container || ctx.parentFunctionScopes.includes(container)) {
                    relevantScopeKeys.add(ctx.scopeKey)
                }
            }
        } else {
            for (const ctx of ownedScopes) {
                relevantScopeKeys.add(ctx.scopeKey)
            }
        }
    } else {
        // File-local helper function: visible from every scope in the file
        for (const ctx of ownedScopes) {
            relevantScopeKeys.add(ctx.scopeKey)
        }
    }

    // 1. Enclosing / relevant scope eval* / assignin calls -> partial
    for (const evalCall of dynamic.evalCalls) {
        if (relevantScopeKeys.has(evalCall.scopeKey)) {
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} inside enclosing scope prevents complete reference analysis for "${target.symbolName ?? 'local symbol'}".`
            })
        }
    }

    // 1b. Unassigned `load` or workspace-serializing `save` inside a relevant scope dynamically
    // binds or reads local variables by identifier name -> partial for variable targets.
    if (isVariableTarget) {
        for (const wsCall of dynamic.workspaceLoadSaveCalls) {
            if (!relevantScopeKeys.has(wsCall.scopeKey)) {
                continue
            }
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: wsCall.range,
                expression: wsCall.expression,
                reason: `${wsCall.kind === 'load' ? 'Unassigned load' : 'Workspace save'} inside enclosing scope dynamically ${wsCall.kind === 'load' ? 'binds or overwrites' : 'references'} local variable "${target.symbolName ?? ''}" by name.`
            })
        }
    }

    // 2. Enclosing / relevant scope run(...) calls
    for (const runCall of dynamic.runCalls) {
        if (!relevantScopeKeys.has(runCall.scopeKey)) {
            continue
        }
        if (isVariableTarget) {
            // Conservatively downgrade all local variables in a calling function that invokes run(...)
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `Function invokes ${runCall.expression}; local variable "${target.symbolName ?? ''}" cannot be statically verified as disjoint from the executed script.`
            })
        } else {
            // For local/nested functions: script executed inside this function can call local/nested functions
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `Function invokes ${runCall.expression}, which executes in this scope and may call local/nested function "${target.symbolName ?? ''}".`
            })
        }
    }

    // 3. For local/nested functions: same-file feval / str2func literal matches & dynamic calls
    if (!isVariableTarget && target.symbolName != null) {
        for (const call of dynamic.stringDispatchCalls) {
            if (!relevantScopeKeys.has(call.scopeKey) || call.kind === 'runtests') {
                continue
            }
            if (call.isUnresolved) {
                extraUnresolved.push({
                    causeCode: 'dynamic_dispatch',
                    uri: entry.uri,
                    range: call.range,
                    expression: call.expression,
                    reason: call.unresolvedReason ?? `Dynamic ${call.kind} inside file could invoke local/nested function "${target.symbolName}".`
                })
            } else {
                for (const litTarget of call.literalTargets) {
                    if (litTarget.components.length === 1 && litTarget.components[0].name === target.symbolName) {
                        occurrences.record({
                            location: Location.create(entry.uri, litTarget.components[0].range),
                            role: 'string_dispatch',
                            expression: call.expression
                        })
                    }
                }
            }
        }
    }

    // 4. Cross-workspace `'caller'` propagation for `evalin` / `assignin` targeting `'caller'` or dynamic workspace
    if (isVariableTarget) {
        const keysToScan: Iterable<string> = workspaceKeysToCheckCaller ??
            Array.from(deps.fileInfoIndex.getAllEntries()).map(e => e.canonicalKey)
        const selfKey = canonicalFileKey(canonicalUri)

        for (const key of keysToScan) {
            const otherEntry = deps.trackedView != null
                ? deps.trackedView.getEntryByCanonicalKey(key)
                : deps.fileInfoIndex.getEntryByCanonicalKey(key)
            if (otherEntry == null || otherEntry.status !== 'ok' || otherEntry.codeInfo == null) {
                continue
            }
            let otherDynamic = dynamic
            if (key !== selfKey) {
                const otherSource = SourceIndex.forEntry(otherEntry, deps.documentManager, deps.trackedView)
                const otherScopes = collectOwnedScopes(otherEntry.codeInfo, otherSource, inheritNestedImports)
                const otherFsPath = tryGetNormalizedFsPath(otherEntry.uri) ?? ''
                otherDynamic = analyzeFileDynamicDispatch(otherEntry.codeInfo, otherSource, otherFsPath, otherScopes)
            }
            for (const evalCall of otherDynamic.evalCalls) {
                if (!evalCall.targetsCallerOrDynamicWorkspace) {
                    continue
                }
                // Avoid duplicate entry if already reported in enclosing scope of self
                if (key === selfKey && relevantScopeKeys.has(evalCall.scopeKey)) {
                    continue
                }
                extraUnresolved.push({
                    causeCode: 'dynamic_dispatch',
                    uri: otherEntry.uri,
                    range: evalCall.range,
                    expression: evalCall.expression,
                    reason: `Workspace file invokes ${evalCall.kind} targeting 'caller' or a dynamic workspace, which can read or mutate local variable "${target.symbolName ?? ''}".`
                })
            }
        }
    }

    return { extraUnresolved }
}

function collectLocalClassDynamicDispatch (
    classFileKeys: ReadonlySet<string>,
    memberName: string,
    memberKind: 'method' | 'property',
    deps: CrossFileReferencesDependencies,
    occurrences: ReferenceOccurrenceCollector
): { extraUnresolved: UnresolvedCandidateInfo[] } {
    const extraUnresolved: UnresolvedCandidateInfo[] = []

    const inheritNestedImports = deps.inheritNestedImports !== false
    for (const key of classFileKeys) {
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(key)
            : deps.fileInfoIndex.getEntryByCanonicalKey(key)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            continue
        }
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)
        const fileFsPath = tryGetNormalizedFsPath(entry.uri) ?? ''
        const dynamic = analyzeFileDynamicDispatch(codeInfo, sourceIndex, fileFsPath, ownedScopes)

        for (const evalCall of dynamic.evalCalls) {
            extraUnresolved.push({
                causeCode: 'dynamic_dispatch',
                uri: entry.uri,
                range: evalCall.range,
                expression: evalCall.expression,
                reason: `Dynamic execution via ${evalCall.kind} inside class file prevents complete analysis for private ${memberKind} "${memberName}".`
            })
        }
        for (const runCall of dynamic.runCalls) {
            extraUnresolved.push({
                causeCode: 'script_scope_uncertain',
                uri: entry.uri,
                range: runCall.range,
                expression: runCall.expression,
                reason: `${runCall.expression} inside class file prevents complete analysis for private ${memberKind} "${memberName}".`
            })
        }
        if (memberKind === 'method') {
            for (const call of dynamic.stringDispatchCalls) {
                if (call.kind === 'runtests') {
                    continue
                }
                if (call.isUnresolved) {
                    extraUnresolved.push({
                        causeCode: 'dynamic_dispatch',
                        uri: entry.uri,
                        range: call.range,
                        expression: call.expression,
                        reason: call.unresolvedReason ?? `Dynamic ${call.kind} inside class file could invoke private method "${memberName}".`
                    })
                } else {
                    for (const litTarget of call.literalTargets) {
                        if (litTarget.components.length === 1 && litTarget.components[0].name === memberName) {
                            occurrences.record({
                                location: Location.create(entry.uri, litTarget.components[0].range),
                                role: 'string_dispatch',
                                expression: call.expression
                            })
                        }
                    }
                }
            }
        }
    }

    return { extraUnresolved }
}

interface LocalCallerWorkspaceCoverage {
    readonly failedFiles: readonly string[]
    readonly skippedFiles: readonly string[]
    readonly discoveryError?: string
}

function collectLocalClassUnresolvedReceiverCandidates (
    classFileKeys: ReadonlySet<string>,
    memberName: string,
    memberKind: 'method' | 'property',
    recordedKeys: ReadonlySet<string>,
    deps: CrossFileReferencesDependencies,
    skipKeys?: ReadonlySet<string>
): UnresolvedCandidateInfo[] {
    const unresolved: UnresolvedCandidateInfo[] = []
    const seen = new Set<string>()
    const inheritNestedImports = deps.inheritNestedImports !== false

    const pushCandidate = (
        causeCode: UnresolvedCandidateInfo['causeCode'],
        uri: string,
        range: Range,
        expression: string,
        reason: string
    ): void => {
        const key = `${canonicalFileKey(uri)}|${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}|${causeCode}`
        if (seen.has(key)) {
            return
        }
        seen.add(key)
        unresolved.push({ causeCode, uri, range, expression, reason })
    }

    for (const fileKey of classFileKeys) {
        if (skipKeys?.has(fileKey) === true) {
            continue
        }
        const entry = deps.trackedView != null
            ? deps.trackedView.getEntryByCanonicalKey(fileKey)
            : deps.fileInfoIndex.getEntryByCanonicalKey(fileKey)
        const codeInfo = entry?.status === 'ok' ? entry.codeInfo : undefined
        if (entry == null || codeInfo == null) {
            continue
        }
        const sourceIndex = SourceIndex.forEntry(entry, deps.documentManager, deps.trackedView)
        const ownedScopes = collectOwnedScopes(codeInfo, sourceIndex, inheritNestedImports)

        for (const ctx of ownedScopes) {
            // 1. Variable dotted accesses (`other.secret`, `b.helper()` in Static methods, `obj(1).secret`, `obj.(k)`)
            for (const varInfo of ctx.scope.variables.values()) {
                for (const varRef of varInfo.references) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, varRef.components)
                        : {
                                components: varRef.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }
                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== memberName) {
                            continue
                        }
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[k].range)))) {
                            continue
                        }
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            comps[k].range,
                            comps.slice(0, k + 1).map(c => c.name).join('.'),
                            `Untyped or non-self receiver access to private class ${memberKind} "${memberName}" cannot be statically proven disjoint.`
                        )
                    }

                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = Range.create(
                                sourceIndex.offsetToPosition(exprStart),
                                sourceIndex.offsetToPosition(exprEnd)
                            )
                            const exprText = sourceIndex.text.slice(exprStart, exprEnd).trim()
                            pushCandidate(
                                'dynamic_dispatch',
                                entry.uri,
                                exprRange,
                                exprText.length > 0 ? exprText : `${comps[0].name}.${memberName}`,
                                `Indexed, chained, or dynamic receiver access inside class file could target private ${memberKind} "${memberName}".`
                            )
                        }
                    }
                }
            }

            // 2. Call-result chained/dynamic accesses (`getSelf().secret`, `Box().helper()`) & non-self function-syntax calls (`helper(other)`)
            for (const refInfo of ctx.scope.functionOrUnboundReferences.values()) {
                for (const ref of refInfo.references) {
                    const recovered = sourceIndex != null
                        ? recoverDottedChainAt(sourceIndex, ref.components)
                        : {
                                components: ref.components,
                                recoveredCount: 0,
                                isFunctionHandle: false,
                                hasChainedAccessAfterCallOrIndex: false,
                                hasDynamicMemberAccess: false,
                                parseAmbiguous: false
                            }
                    const comps = recovered.components
                    if (comps.length === 0) {
                        continue
                    }

                    for (let k = 1; k < comps.length; k++) {
                        if (comps[k].name !== memberName) {
                            continue
                        }
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[k].range)))) {
                            continue
                        }
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            comps[k].range,
                            comps.slice(0, k + 1).map(c => c.name).join('.'),
                            `Unresolved dotted access to private class ${memberKind} "${memberName}" inside class file.`
                        )
                    }

                    if (
                        sourceIndex != null &&
                        (recovered.hasDynamicMemberAccess || recovered.hasChainedAccessAfterCallOrIndex || recovered.parseAmbiguous)
                    ) {
                        const tailEndOffset = sourceIndex.positionToOffset(comps[comps.length - 1].range.end)
                        const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, tailEndOffset, memberName)
                        if (inspected.kind !== 'no_match' || recovered.parseAmbiguous) {
                            const exprStart = sourceIndex.positionToOffset(comps[0].range.start)
                            const exprEnd = inspected.kind !== 'no_match' ? inspected.endOffset : tailEndOffset
                            const exprRange = Range.create(
                                sourceIndex.offsetToPosition(exprStart),
                                sourceIndex.offsetToPosition(exprEnd)
                            )
                            const exprText = sourceIndex.text.slice(exprStart, exprEnd).trim()
                            pushCandidate(
                                'dynamic_dispatch',
                                entry.uri,
                                exprRange,
                                exprText.length > 0 ? exprText : `${comps[0].name}.${memberName}`,
                                `Chained or dynamic call-result access inside class file could target private ${memberKind} "${memberName}".`
                            )
                        }
                    }

                    if (memberKind === 'method' && comps.length === 1 && comps[0].name === memberName) {
                        if (recordedKeys.has(referenceLocationKey(Location.create(entry.uri, comps[0].range)))) {
                            continue
                        }
                        const localBinding = findLocalFunctionOrMethodBinding(memberName, ref.firstArgIdName, ctx, codeInfo, inheritNestedImports)
                        if (localBinding != null && localBinding.kind !== 'ambiguous_import') {
                            continue
                        }
                        // Non-static private method function-syntax calls require at least one argument (unless passed as a function handle `@helper`).
                        if (!recovered.isFunctionHandle && (ref.firstArgIdName == null || ref.firstArgIdName.length === 0) && sourceIndex != null) {
                            const afterEnd = skipForwardWsAndContinuations(sourceIndex.text, sourceIndex.positionToOffset(comps[0].range.end))
                            if (/^\(\s*\)/.test(sourceIndex.text.slice(afterEnd))) {
                                continue
                            }
                        }
                        pushCandidate(
                            'unverified_reference',
                            entry.uri,
                            comps[0].range,
                            memberName,
                            `Potential function-syntax call to private class method "${memberName}" with non-self or untyped argument cannot be statically resolved.`
                        )
                    }
                }
            }
        }

        // 3. Constructor/class-reference chained or dynamic accesses (`MyClass().secretProp`, `MyClass().secretMethod()`, `MyClass.(k)`)
        if (sourceIndex != null) {
            for (const classRefInfo of codeInfo.classReferences.values()) {
                for (const classRef of classRefInfo.references) {
                    const recovered = recoverClassRefMember(sourceIndex, classRef)
                    const firstMember = recovered.trailingComponents[0]
                    if (
                        firstMember != null &&
                        firstMember.name === memberName &&
                        !recordedKeys.has(referenceLocationKey(Location.create(entry.uri, firstMember.range)))
                    ) {
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            firstMember.range,
                            `${classRef.name}.${memberName}`,
                            `Class-qualified access to private class ${memberKind} "${memberName}" inside class file cannot be statically excluded.`
                        )
                    } else if (firstMember == null && recovered.hasDynamicMemberAccess) {
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            classRef.range,
                            `${classRef.name}.(...)`,
                            `Dynamic class-qualified access inside class file could target private ${memberKind} "${memberName}".`
                        )
                    }

                    const classEndOffset = sourceIndex.positionToOffset(classRef.range.end)
                    const inspected = inspectChainedOrDynamicReceiverAccess(sourceIndex, classEndOffset, memberName)
                    if (inspected.kind !== 'no_match') {
                        const exprStart = sourceIndex.positionToOffset(classRef.range.start)
                        const exprRange = Range.create(
                            sourceIndex.offsetToPosition(exprStart),
                            sourceIndex.offsetToPosition(inspected.endOffset)
                        )
                        const exprText = sourceIndex.text.slice(exprStart, inspected.endOffset).trim()
                        pushCandidate(
                            'dynamic_dispatch',
                            entry.uri,
                            exprRange,
                            exprText.length > 0 ? exprText : `${classRef.name}().${memberName}`,
                            `Chained or dynamic constructor-result access inside class file could target private ${memberKind} "${memberName}".`
                        )
                    }
                }
            }
        }
    }

    return unresolved
}

function analyzeLocalReferences (
    target: Extract<TargetDescriptor, { kind: 'local_file' | 'local_class' }>,
    canonicalUri: string,
    position: Position,
    deps: CrossFileReferencesDependencies,
    workspaceKeysToCheckCaller?: ReadonlySet<string>,
    callerWorkspaceCoverage?: LocalCallerWorkspaceCoverage
): ReferenceFindings {
    const occurrences = new ReferenceOccurrenceCollector()
    for (const location of target.localLocations) {
        occurrences.record({ location, role: 'identifier' })
    }
    const localClassFileKeys = target.kind === 'local_class'
        ? new Set([target.canonicalClassDefKey, ...deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey)])
        : null
    const dynamic = target.kind === 'local_file'
        ? collectLocalFileDynamicDispatch(canonicalUri, position, target, deps, occurrences, workspaceKeysToCheckCaller)
        : collectLocalClassDynamicDispatch(
            localClassFileKeys as ReadonlySet<string>,
            target.memberName, target.memberKind, deps, occurrences
        )
    const recordedKeys = target.kind === 'local_class'
        ? new Set<string>([
            ...target.localLocations.map(loc => referenceLocationKey(loc)),
            ...target.localDeclarations.map(loc => referenceLocationKey(loc))
        ])
        : null
    const unresolved = target.kind === 'local_file'
        ? (target.unresolvedLocalCandidates ?? [])
        : collectLocalClassUnresolvedReceiverCandidates(
            localClassFileKeys as ReadonlySet<string>,
            target.memberName,
            target.memberKind,
            recordedKeys as ReadonlySet<string>,
            deps
        )
    return {
        occurrences,
        coverage: analyzedReferences(
            target.symbolScope,
            [...(callerWorkspaceCoverage?.failedFiles ?? [])],
            [...(callerWorkspaceCoverage?.skippedFiles ?? [])],
            [...unresolved, ...dynamic.extraUnresolved],
            callerWorkspaceCoverage?.discoveryError
        )
    }
}

interface ClassFolderDiagnostics {
    readonly validDirectMemberKeys: Set<string>
    readonly validPrivateHelperKeys: Set<string>
    readonly failedFiles: string[]
    readonly skippedFiles: string[]
}

function resolveClassFolderErrorState (
    classDefFolder: string | undefined,
    workspaceIndexer: WorkspaceIndexer,
    wsState: WorkspaceIndexStatusView
): { status: 'ok' | 'indexing' | 'partial' | 'failed', error?: string } {
    if (classDefFolder == null) {
        return { status: 'ok' }
    }
    if (typeof workspaceIndexer.getClassFolderErrorState === 'function') {
        const direct = workspaceIndexer.getClassFolderErrorState(classDefFolder)
        if (direct.status !== 'ok') {
            return direct
        }
    }
    if (wsState.state === 'indexing') {
        return {
            status: 'indexing',
            error: `Indexing is still in progress for ${classDefFolder}.`
        }
    }
    if (wsState.state === 'failed') {
        return {
            status: 'failed',
            error: wsState.error ?? 'Workspace indexing failed.'
        }
    }
    if (wsState.state === 'partial' && wsState.error != null && wsState.error.length > 0) {
        return {
            status: 'partial',
            error: wsState.error
        }
    }
    return { status: 'ok' }
}

function collectClassFolderDiagnostics (
    classDefFolder: string | undefined,
    fileInfoIndex: FileInfoIndex,
    documentManager: TextDocuments<TextDocument>,
    wsState: WorkspaceIndexDiagnosticState
): ClassFolderDiagnostics {
    const validDirectMemberKeys = new Set<string>()
    const validPrivateHelperKeys = new Set<string>()
    const failedByKey = new Map<string, string>()
    const skippedByKey = new Map<string, string>()

    if (classDefFolder == null) {
        return { validDirectMemberKeys, validPrivateHelperKeys, failedFiles: [], skippedFiles: [] }
    }

    const addValidKey = (relation: ClassFolderRelation, key: string): void => {
        if (relation === 'direct_method') {
            validDirectMemberKeys.add(key)
        } else if (relation === 'private_helper') {
            validPrivateHelperKeys.add(key)
        }
    }

    const removeValidKey = (key: string): void => {
        validDirectMemberKeys.delete(key)
        validPrivateHelperKeys.delete(key)
    }

    // 1. Inspect indexed/failed/skipped descendants for direct `@Class/*.m`
    //    and direct `@Class/private/*.m` (excluding unrelated nested subtrees like `@Class/nested/`).
    const folder = prepareCanonicalFolderKey(classDefFolder)
    for (const entry of fileInfoIndex.getEntriesWithinFolder(folder, false)) {
        const relation = classifyClassFolderRelation(entry.uri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        if (entry.status === 'ok' && entry.codeInfo != null) {
            addValidKey(relation, entry.canonicalKey)
        } else if (entry.status === 'skippedSizeLimit') {
            skippedByKey.set(entry.canonicalKey, entry.uri)
        } else {
            failedByKey.set(entry.canonicalKey, entry.uri)
        }
    }

    // 2. Reconcile every open document in `@Class/*.m` and `@Class/private/*.m`
    for (const doc of documentManager.all()) {
        const canonicalDocUri = toCanonicalFileUri(doc.uri)
        const relation = classifyClassFolderRelation(canonicalDocUri, classDefFolder)
        if (relation === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalDocUri)
        const entry = fileInfoIndex.getEntryByCanonicalKey(key)
        const classification = classifyWorkspaceEntry(entry, doc.version)

        if (classification === 'usable') {
            addValidKey(relation, key)
            failedByKey.delete(key)
            skippedByKey.delete(key)
        } else if (classification === 'size-skipped') {
            removeValidKey(key)
            failedByKey.delete(key)
            skippedByKey.set(key, canonicalDocUri)
        } else {
            removeValidKey(key)
            skippedByKey.delete(key)
            failedByKey.set(key, canonicalDocUri)
        }
    }

    // 3. Merge workspace failed/skipped metadata for any `@Class` or `@Class/private` file
    for (const uri of wsState.failedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !skippedByKey.has(key)) {
            failedByKey.set(key, canonicalUri)
        }
    }
    for (const uri of wsState.skippedFiles) {
        const canonicalUri = toCanonicalFileUri(uri)
        if (classifyClassFolderRelation(canonicalUri, classDefFolder) === 'none') {
            continue
        }
        const key = canonicalFileKey(canonicalUri)
        if (!validDirectMemberKeys.has(key) && !validPrivateHelperKeys.has(key) && !failedByKey.has(key)) {
            skippedByKey.set(key, canonicalUri)
        }
    }

    return {
        validDirectMemberKeys,
        validPrivateHelperKeys,
        failedFiles: Array.from(failedByKey.values()).sort(),
        skippedFiles: Array.from(skippedByKey.values()).sort()
    }
}

/**
 * Inspects valid `@Class/private/*.m` helper files for potential dynamic-receiver accesses
 * to a private instance method or private property (`obj.member` or `member(obj)`).
 * MATLAB grants `@Class/private/` functions private access to the owning class while
 * `computeCodeData` emits `hasClassInfo = 0` for them, so any matching member reference
 * inside `@Class/private/` must be reported as an unresolved candidate (`partial`).
 */
function analyzeClassFolderReferences (
    target: Extract<TargetDescriptor, { kind: 'local_class' }>,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexDiagnosticState
): ReferenceFindings {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const classFileKeys = new Set<string>([
        target.canonicalClassDefKey,
        ...deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey),
        ...diag.validDirectMemberKeys,
        ...diag.validPrivateHelperKeys
    ])
    const occurrences = new ReferenceOccurrenceCollector()
    for (const location of target.localLocations) {
        occurrences.record({ location, role: 'identifier' })
    }
    const dyn = collectLocalClassDynamicDispatch(classFileKeys, target.memberName, target.memberKind, deps, occurrences)
    const recordedKeys = new Set<string>([
        ...target.localLocations.map(loc => referenceLocationKey(loc)),
        ...target.localDeclarations.map(loc => referenceLocationKey(loc))
    ])
    const unresolvedCandidates = [
        ...collectLocalClassUnresolvedReceiverCandidates(
            classFileKeys,
            target.memberName,
            target.memberKind,
            recordedKeys,
            deps
        ),
        ...dyn.extraUnresolved
    ]
    return {
        occurrences,
        coverage: analyzedReferences('class', diag.failedFiles, diag.skippedFiles, unresolvedCandidates, discoveryError)
    }
}

async function analyzePrivateStaticMethodReferences (
    target: Extract<TargetDescriptor, { kind: 'private_static_method' }>,
    deps: CrossFileReferencesDependencies,
    wsState: WorkspaceIndexDiagnosticState
): Promise<ReferenceFindings> {
    const folderErrorState = resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, wsState)
    if (folderErrorState.status === 'indexing') {
        throw new ResponseError(
            LSPErrorCodes.ContentModified,
            folderErrorState.error ?? 'Class folder indexing is still in progress.'
        )
    }
    if (folderErrorState.status === 'failed') {
        throw new ResponseError(
            ErrorCodes.InternalError,
            folderErrorState.error ?? 'Class folder indexing failed.'
        )
    }
    const discoveryError = folderErrorState.status === 'partial' ? folderErrorState.error : undefined

    const classKeys = deps.fileInfoIndex.getClassContributionKeys(target.canonicalClassDefKey)
    const diag = collectClassFolderDiagnostics(
        target.classDefFolder,
        deps.fileInfoIndex,
        deps.documentManager,
        wsState
    )
    const keysToScan = new Set<string>([
        target.canonicalClassDefKey,
        ...classKeys,
        ...diag.validDirectMemberKeys,
        ...diag.validPrivateHelperKeys
    ])
    const skippedKeySet = new Set(diag.skippedFiles.map(u => canonicalFileKey(u)))
    const privateStaticContext = computeStaticInheritanceContext(
        target,
        null,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.trackedView
    )
    const scan = await verifyAndScanEntries(keysToScan, target, deps, skippedKeySet, privateStaticContext)
    const failedByKey = new Map<string, string>()
    for (const uri of [...diag.failedFiles, ...scan.extraFailedFiles]) {
        const canonical = toCanonicalFileUri(uri)
        const key = canonicalFileKey(canonical)
        if (!failedByKey.has(key)) {
            failedByKey.set(key, canonical)
        }
    }
    const failedFiles = Array.from(failedByKey.values()).sort()
    const skippedFiles = [...diag.skippedFiles].sort()
    return {
        occurrences: scan.occurrences,
        coverage: analyzedReferences('class', failedFiles, skippedFiles, scan.unresolvedCandidates, discoveryError)
    }
}

async function awaitActiveClassFolderIndexing (
    classDefFolder: string | undefined,
    deps: CrossFileReferencesDependencies
): Promise<WorkspaceIndexDiagnosticState> {
    const timeoutMs = resolveWorkspaceIndexTimeoutMs(
        deps.workspaceIndexTimeoutMs,
        (await ConfigurationManager.getConfiguration()).workspaceIndexTimeoutMs
    )
    if (classDefFolder != null && typeof deps.workspaceIndexer.ensureClassFolderReady === 'function') {
        try {
            await deps.workspaceIndexer.ensureClassFolderReady(classDefFolder, timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    let wsState = deps.workspaceIndexer.getDiagnosticState()
    if (classDefFolder != null && wsState.state === 'indexing' && typeof deps.workspaceIndexer.ensureWorkspaceIndexed === 'function') {
        try {
            wsState = await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, msg)
        }
    }
    return wsState
}

/**
 * Resolves the canonical `TargetDescriptor` at `(uri, position)`, normalizing both
 * declaration-site and usage-site requests.
 */
export async function resolveTargetDescriptor (
    uri: string,
    position: Position,
    deps: CrossFileReferencesDependencies
): Promise<TargetDescriptor> {
    const localInspection = inspectTargetLocally(
        uri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.inheritNestedImports !== false,
        deps.trackedView
    )
    if (localInspection.kind !== 'external_usage') {
        return localInspection
    }
    return await resolveExternalUsageToTarget(localInspection, uri, deps)
}

type AnalyzedTarget = Exclude<TargetDescriptor, { kind: 'none' | 'unsupported' }>

export interface AnalyzedReferenceAttempt {
    readonly kind: 'analyzed'
    readonly target: AnalyzedTarget
    readonly snapshot: WorkspaceAnalysisSnapshot
    readonly occurrences: ReferenceOccurrences
    readonly coverage: ReferenceCoverage
    readonly effectiveEligibleKeys?: ReadonlySet<string>
    readonly hierarchy?: ClassHierarchyIndex
    readonly targetDeclarations: readonly Location[]
}

export type SingleReferenceAttemptOutcome =
    | { readonly kind: 'invalidated', readonly reason: string }
    | { readonly kind: 'noPositionTarget', readonly snapshot: WorkspaceAnalysisSnapshot }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly target: Extract<TargetDescriptor, { kind: 'unsupported' | 'test_method' }> | WorkspaceTargetDescriptor
        readonly targetDeclarations: readonly Location[]
        readonly snapshot: WorkspaceAnalysisSnapshot
    }
    | AnalyzedReferenceAttempt

/** Analyze a prepared open or closed target once. The caller owns consistency retries. */
export async function runSingleCrossFileReferencesAttempt (
    uri: string,
    position: Position,
    deps: CrossFileReferencesDependencies,
    { includeContentHashes, preparedWorkspace, preparedConfig, preparedPathEpoch, packagedCode }: SingleReferenceAttemptOptions = {
        includeContentHashes: false
    }
): Promise<SingleReferenceAttemptOutcome> {
    function analyzed (
        target: AnalyzedTarget,
        snapshot: WorkspaceAnalysisSnapshot,
        findings: ReferenceFindings,
        effectiveEligibleKeys?: ReadonlySet<string>,
        hierarchy?: ClassHierarchyIndex
    ): AnalyzedReferenceAttempt {
        const targetDeclarations = 'localDeclarations' in target ? target.localDeclarations : target.declarations
        return {
            kind: 'analyzed',
            target,
            snapshot,
            occurrences: findings.occurrences.finalize(targetDeclarations),
            coverage: findings.coverage,
            effectiveEligibleKeys,
            hierarchy,
            targetDeclarations
        }
    }

    function localOutcome (
        target: Extract<TargetDescriptor, { kind: 'none' | 'unsupported' | 'local_file' | 'local_class' }>,
        snapshot: WorkspaceAnalysisSnapshot,
        callerKeys?: ReadonlySet<string>,
        coverage?: LocalCallerWorkspaceCoverage
    ): SingleReferenceAttemptOutcome {
        if (target.kind === 'none') return { kind: 'noPositionTarget', snapshot }
        if (target.kind === 'unsupported') {
            return { kind: 'unsupported', target, reason: target.reason, targetDeclarations: target.localDeclarations, snapshot }
        }
        const findings = analyzeLocalReferences(target, canonicalUri, position, deps, callerKeys, coverage)
        return analyzed(target, snapshot, findings, callerKeys)
    }

    const canonicalUri = toCanonicalFileUri(uri)
    const targetEntry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    if (targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        throw new ResponseError(LSPErrorCodes.RequestFailed, reason)
    }

    const initialInspection = inspectTargetLocally(
        canonicalUri,
        position,
        deps.fileInfoIndex,
        deps.documentManager,
        deps.requestType,
        deps.inheritNestedImports !== false,
        deps.trackedView
    )

    if (initialInspection.kind === 'none' || initialInspection.kind === 'unsupported') {
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes })
        return localOutcome(initialInspection, snapshot)
    }

    if (initialInspection.kind === 'local_file') {
        const isVarLocal =
            initialInspection.localSubtype === 'function_local_var' ||
            initialInspection.localSubtype === 'nested_shared_var' ||
            initialInspection.localSubtype === 'persistent_var'

        let wsState: WorkspaceIndexState | undefined
        let workspaceKeysForCallerCheck: ReadonlySet<string> | undefined
        let callerWorkspaceCoverage: LocalCallerWorkspaceCoverage | undefined
        if (isVarLocal) {
            const inspectedCodeInfo = targetEntry.codeInfo
            const inspectedGeneration = targetEntry.generation
            if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
            const cfg = preparedConfig ?? await ConfigurationManager.getConfiguration()
            if (!cfg.indexWorkspace || typeof deps.workspaceIndexer.ensureWorkspaceIndexed !== 'function') {
                callerWorkspaceCoverage = {
                    failedFiles: [],
                    skippedFiles: [],
                    discoveryError: 'Workspace indexing is disabled or unavailable for cross-workspace caller analysis.'
                }
            } else {
                let wsEnsureError: string | undefined
                try {
                    wsState = preparedWorkspace ?? await deps.workspaceIndexer.ensureWorkspaceIndexed(
                        resolveWorkspaceIndexTimeoutMs(deps.workspaceIndexTimeoutMs, cfg.workspaceIndexTimeoutMs)
                    )
                } catch (err: unknown) {
                    wsEnsureError = err instanceof Error ? err.message : String(err)
                }
                if (wsState == null || (wsState.state !== 'complete' && wsState.state !== 'partial')) {
                    callerWorkspaceCoverage = {
                        failedFiles: wsState?.failedFiles ?? [],
                        skippedFiles: wsState?.skippedFiles ?? [],
                        discoveryError: wsEnsureError ?? wsState?.error ?? `Workspace indexing is unavailable (${wsState?.state ?? 'error'}) for cross-workspace caller analysis.`
                    }
                } else {
                    const eligible = collectEligibleWorkspaceKeys(wsState, cfg, deps)
                    workspaceKeysForCallerCheck = eligible.keysToIndex
                    callerWorkspaceCoverage = eligible
                }
            }
            const current = deps.trackedView != null
                ? deps.trackedView.getEntry(canonicalUri)
                : deps.fileInfoIndex.getEntry(canonicalUri)
            if (current?.codeInfo !== inspectedCodeInfo || current.generation !== inspectedGeneration) {
                return { kind: 'invalidated', reason: 'Target changed during local variable caller discovery.' }
            }
        }

        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            includeContentHashes,
            workspaceState: wsState,
            scannedFileKeys: workspaceKeysForCallerCheck
        })
        const outcome = localOutcome(initialInspection, snapshot, workspaceKeysForCallerCheck, callerWorkspaceCoverage)
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Index state changed during local-file reference analysis.' }
        }
        return outcome
    }

    if (initialInspection.kind === 'local_class') {
        if (initialInspection.classDefFolder == null) {
            const snapshot = captureWorkspaceAnalysisSnapshot(deps, { includeContentHashes })
            const outcome = localOutcome(initialInspection, snapshot)
            if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
                return { kind: 'invalidated', reason: 'Index state changed during single-file class reference analysis.' }
            }
            return outcome
        }

        if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
        const wsState = await awaitActiveClassFolderIndexing(initialInspection.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing was in progress during local-class reference analysis.' }
        }
        const pathEpoch = deps.pathSynchronizer.getPathEpoch()
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes
        })
        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType,
            deps.inheritNestedImports !== false,
            deps.trackedView
        )
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder or open documents changed during local-class reference analysis.' }
        }
        if (refreshed.kind === 'local_class') {
            return analyzed(refreshed, snapshot, analyzeClassFolderReferences(refreshed, deps, wsState))
        }
        if (refreshed.kind === 'none' || refreshed.kind === 'local_file' || refreshed.kind === 'unsupported') {
            return localOutcome(refreshed, snapshot)
        }
        // Scope transitioned from local_class to workspace/private_static_method -> consumes this attempt!
        return { kind: 'invalidated', reason: `Target scope transitioned from local_class to ${refreshed.kind} during attempt.` }
    }

    if (initialInspection.kind === 'private_static_method') {
        if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())
        const wsState = await awaitActiveClassFolderIndexing(initialInspection.classDefFolder, deps)
        if (resolveClassFolderErrorState(initialInspection.classDefFolder, deps.workspaceIndexer, wsState).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing was in progress during private-static reference analysis.' }
        }
        let pathEpoch: number
        if (preparedPathEpoch != null) {
            pathEpoch = preparedPathEpoch
        } else {
            try {
                pathEpoch = await deps.pathSynchronizer.ensurePathReady()
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err)
                throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
            }
        }
        const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes
        })
        const refreshed = inspectTargetLocally(
            canonicalUri,
            position,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.requestType,
            deps.inheritNestedImports !== false,
            deps.trackedView
        )
        if (refreshed.kind !== 'private_static_method') {
            // Scope transitioned from private_static_method -> consumes this attempt!
            return { kind: 'invalidated', reason: `Target scope transitioned from private_static_method to ${refreshed.kind} during attempt.` }
        }
        const privateOutcome = await analyzePrivateStaticMethodReferences(refreshed, deps, wsState)
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(refreshed.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder or open documents changed during private-static reference analysis.' }
        }
        return analyzed(refreshed, snapshot, privateOutcome)
    }

    // Workspace-scoped target or external usage site: single attempt!
    const config = preparedConfig ?? await ConfigurationManager.getConfiguration()
    if (!config.indexWorkspace) {
        throw new ResponseError(
            LSPErrorCodes.ServerCancelled,
            'Cross-file references require MATLAB.indexWorkspace to be enabled.'
        )
    }

    const timeoutMs = resolveWorkspaceIndexTimeoutMs(
        deps.workspaceIndexTimeoutMs,
        config.workspaceIndexTimeoutMs
    )
    if (preparedWorkspace == null) await deps.documentIndexer.ensureAllOpenDocumentsIndexed(deps.documentManager.all())

    const refreshedTargetEntry = deps.trackedView != null
        ? deps.trackedView.getEntry(canonicalUri)
        : deps.fileInfoIndex.getEntry(canonicalUri)
    if (refreshedTargetEntry == null || refreshedTargetEntry.status !== 'ok' || refreshedTargetEntry.codeInfo == null) {
        const reason = refreshedTargetEntry?.errorInfo ?? `Target document failed to index: ${canonicalUri}`
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    let wsState: WorkspaceIndexState
    try {
        wsState = preparedWorkspace ?? await deps.workspaceIndexer.ensureWorkspaceIndexed(timeoutMs)
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new ResponseError(ErrorCodes.InternalError, msg)
    }
    if (wsState.state === 'failed') {
        throw new ResponseError(ErrorCodes.InternalError, wsState.error ?? 'Workspace indexing failed.')
    }
    if (wsState.state === 'idle') {
        throw new ResponseError(LSPErrorCodes.ServerCancelled, 'Workspace indexing is disabled or unsupported by the client.')
    }

    let pathEpoch: number
    if (preparedPathEpoch != null) {
        pathEpoch = preparedPathEpoch
    } else {
        try {
            pathEpoch = await deps.pathSynchronizer.ensurePathReady()
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err)
            throw new ResponseError(ErrorCodes.InternalError, `MATLAB path synchronization failed: ${msg}`)
        }
    }

    const eligible = collectEligibleWorkspaceKeys(wsState, config, deps)
    const effectiveEligibleKeys = eligible.keysToIndex
    const snapshot = captureWorkspaceAnalysisSnapshot(deps, {
        workspaceState: wsState,
        pathEpoch,
        includeContentHashes,
        scannedFileKeys: effectiveEligibleKeys
    })

    const target = await resolveTargetDescriptor(canonicalUri, position, deps)

    if (target.kind === 'none' || target.kind === 'local_file' || target.kind === 'unsupported') {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Workspace changed while resolving target descriptor.' }
        }
        return localOutcome(target, snapshot, effectiveEligibleKeys, eligible)
    }

    if (target.kind === 'local_class') {
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps) ||
            resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder changed during workspace-resolved local-class reference analysis.' }
        }
        const lc = analyzeClassFolderReferences(target, deps, wsState)
        return analyzed(target, snapshot, lc, effectiveEligibleKeys)
    }

    if (target.kind === 'private_static_method') {
        if (resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing') {
            return { kind: 'invalidated', reason: 'Class folder indexing started during private-static reference analysis.' }
        }
        const classSnapshot = captureWorkspaceAnalysisSnapshot(deps, {
            workspaceState: wsState,
            pathEpoch,
            includeContentHashes,
            scannedFileKeys: effectiveEligibleKeys
        })
        const privateOutcome = await analyzePrivateStaticMethodReferences(target, deps, wsState)
        if (
            !isWorkspaceAnalysisSnapshotUnchanged(classSnapshot, deps) ||
            resolveClassFolderErrorState(target.classDefFolder, deps.workspaceIndexer, deps.workspaceIndexer.getStatus()).status === 'indexing'
        ) {
            return { kind: 'invalidated', reason: 'Class folder changed during private-static reference analysis.' }
        }
        return analyzed(target, classSnapshot, privateOutcome, effectiveEligibleKeys)
    }

    const targetFileKey = target.kind === 'static_method'
        ? target.canonicalClassDefKey
        : target.canonicalDefKey

    if (!effectiveEligibleKeys.has(targetFileKey)) {
        if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
            return { kind: 'invalidated', reason: 'Workspace changed while checking target eligibility.' }
        }
        return {
            kind: 'unsupported',
            reason: 'Target declaration is outside the indexed workspace or excluded by workspace ignore rules.',
            target,
            targetDeclarations: target.declarations,
            snapshot
        }
    }

    let hierarchy: ClassHierarchyIndex | undefined = deps.classHierarchyIndex
    let staticInheritance: StaticInheritanceContext | undefined
    if (target.kind === 'static_method') {
        if (hierarchy == null) {
            hierarchy = await buildClassHierarchyIndex(
                {
                    fileInfoIndex: deps.fileInfoIndex,
                    trackedView: deps.trackedView,
                    documentManager: deps.documentManager,
                    pathResolver: deps.pathResolver,
                    externalMetadataProvider: deps.externalMetadataProvider
                },
                snapshot,
                effectiveEligibleKeys
            )
        }
        staticInheritance = computeStaticInheritanceContext(
            target,
            hierarchy,
            deps.fileInfoIndex,
            deps.documentManager,
            deps.trackedView
        )
    }

    const packaged = await packagedCode?.findMentions(
        deps.workspaceIndexer.getWorkspaceFolderUris(),
        target.kind === 'static_method' ? target.memberName : target.name
    )
    const skippedFiles = [...eligible.skippedFiles, ...(packaged?.skippedFiles ?? [])]
    const skippedKeySet = new Set(skippedFiles.map(uri => canonicalFileKey(uri)))
    const scan = packaged == null || packaged.fileKeys.size === 0
        ? await verifyAndScanEntries(effectiveEligibleKeys, target, deps, skippedKeySet, staticInheritance)
        : await verifyAndScanEntries(
            new Set([...effectiveEligibleKeys, ...packaged.fileKeys]),
            target,
            { ...deps, trackedView: packaged.createView(deps.fileInfoIndex, deps.trackedView) },
            skippedKeySet,
            staticInheritance
        )

    if (!isWorkspaceAnalysisSnapshotUnchanged(snapshot, deps)) {
        return { kind: 'invalidated', reason: 'Workspace or open documents changed during cross-file reference scan.' }
    }

    const mergedFailedByKey = new Map(eligible.failedFiles.map(uri => [canonicalFileKey(uri), uri]))
    for (const uri of [...scan.extraFailedFiles, ...(packaged?.failedFiles ?? [])]) {
        const key = canonicalFileKey(uri)
        if (!skippedKeySet.has(key)) {
            mergedFailedByKey.set(key, toCanonicalFileUri(uri))
        }
    }

    const failedFiles = Array.from(mergedFailedByKey.values()).sort()
    const unresolvedCandidates = scan.unresolvedCandidates
    return analyzed(target, snapshot, {
        occurrences: scan.occurrences,
        coverage: analyzedReferences('workspace', failedFiles, skippedFiles, unresolvedCandidates, eligible.discoveryError)
    }, effectiveEligibleKeys, hierarchy)
}

/** Search an open editor document with one retry. A position without a target returns null. */
export async function findCrossFileReferences (
    uri: string,
    position: Position,
    includeDeclaration: boolean,
    deps: CrossFileReferencesDependencies
): Promise<ReferencesWithStatusResult | null> {
    const textDocument = findOpenDocumentByUri(deps.documentManager, uri)
    if (textDocument == null) {
        reportTelemetry(deps.requestType, 'No document')
        throw new ResponseError(ErrorCodes.InvalidParams, `Document is not open: ${uri}`)
    }

    const canonicalUri = toCanonicalFileUri(textDocument.uri)
    const flushedTarget = await deps.documentIndexer.ensureDocumentIndexIsUpdated(textDocument)
    const targetEntry = deps.fileInfoIndex.getEntry(canonicalUri)
    if (!flushedTarget || targetEntry == null || targetEntry.status !== 'ok' || targetEntry.codeInfo == null) {
        const reason = targetEntry?.status === 'skippedSizeLimit'
            ? `Target file exceeds MATLAB.maxFileSizeForAnalysis: ${canonicalUri}`
            : (targetEntry?.errorInfo ?? `Failed to index target document: ${canonicalUri}`)
        reportTelemetry(deps.requestType, 'File not indexed')
        throw new ResponseError(ErrorCodes.InternalError, reason)
    }

    for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
        const outcome = await runSingleCrossFileReferencesAttempt(canonicalUri, position, deps, {
            includeContentHashes: false
        })
        if (outcome.kind === 'invalidated') {
            continue
        }
        reportTelemetry(deps.requestType)
        if (outcome.kind === 'noPositionTarget') return null
        if (outcome.kind === 'unsupported') {
            const { target, targetDeclarations, reason } = outcome
            const local = target.kind === 'unsupported'
                ? target.localLocations
                : findLocalReferencesAndDefinitions(
                    canonicalUri, position, deps.fileInfoIndex, deps.documentManager, deps.requestType
                ).references
            return {
                status: 'unsupported',
                reason,
                symbolScope: target.symbolScope,
                locations: filterDeclarationsIfExcluded(local, targetDeclarations, includeDeclaration)
            }
        }
        const { coverage, occurrences } = outcome
        return {
            locations: occurrences.toLocations({ includeDeclaration }),
            status: coverage.status,
            symbolScope: coverage.symbolScope,
            ...(coverage.failedFiles != null ? { failedFiles: [...coverage.failedFiles] } : {}),
            ...(coverage.skippedFiles != null ? { skippedFiles: [...coverage.skippedFiles] } : {}),
            ...(coverage.unresolvedCandidates != null
                ? { unresolvedCandidates: [...coverage.unresolvedCandidates] }
                : {}),
            ...(coverage.status === 'partial' ? { reason: partialReferenceReason(coverage) } : {})
        }
    }

    throw new ResponseError(
        LSPErrorCodes.ContentModified,
        'Workspace or open documents changed repeatedly during cross-file reference search.'
    )
}
