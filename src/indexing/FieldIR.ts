// Copyright 2026 The MathWorks, Inc.

import type { Range } from 'vscode-languageserver'
import type { MatlabCodeInfo, MatlabFunctionScopeInfo, MatlabGlobalScopeInfo, NamedRange } from './FileInfoIndex'
import type { ScopeImportTable, SourceIndex } from './MatlabSourceRecovery'
import type { FileDynamicDispatchAnalysis } from './DynamicDispatchAnalyzer'

// The field representation shared by extraction, control flow and call binding.
export interface FieldSyntaxIssue {
    readonly uri: string
    readonly range: Range
    readonly expression: string
    readonly reason: string
}

export interface KeyLiteralItem {
    readonly key: string
    readonly range: Range
}

export type StructLiteralShape = 'scalar' | 'non_scalar' | 'unknown_cell'

export type StructLiteralValueWrapper = 'direct' | 'singleton_cell' | 'empty_cell' | 'multi_cell'

export interface StructLiteralOperand {
    readonly keyExpr: FieldExpr
    readonly valueExpr?: FieldExpr
    readonly knownKey?: KeyLiteralItem
    readonly valueWrapper: StructLiteralValueWrapper
}

export interface StructLiteralShapeResult {
    readonly shape: StructLiteralShape
    readonly shapeReason?: string
}

export interface FieldCallExpr {
    readonly kind: 'call'
    readonly capturedCall?: FieldCallExpr
    readonly calleeName: string
    readonly calleeComponents: readonly NamedRange[]
    readonly args: readonly FieldExpr[]
    readonly isCommandSyntax: boolean
    readonly range: Range
    readonly rawText: string
}

export type FieldExpr =
    | {
        readonly kind: 'literal'
        readonly scalarType: 'string' | 'numeric_or_logical'
        readonly stringValue?: string
        readonly handleName?: string
        readonly logicalValue?: boolean
        readonly numericValue?: number
        readonly numericText?: string
        readonly quoteStyle?: 'single' | 'double'
        readonly innerRange?: Range
        readonly range: Range
    }
    | {
        readonly kind: 'cell_literal'
        readonly elements: readonly FieldExpr[]
        readonly isSingleton: boolean
        readonly isEmpty: boolean
        readonly dimensions?: { readonly rows: number, readonly columns: number }
        readonly range: Range
    }
    | {
        readonly kind: 'var'
        readonly name: string
        readonly range: Range
    }
    | {
        readonly kind: 'dotted_access'
        readonly rootName: string
        readonly path: readonly string[]
        readonly componentRanges: readonly Range[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'dynamic_field'
        readonly base: FieldExpr
        readonly keyExpr: FieldExpr
        readonly keyVarName?: string
        readonly keyRange: Range
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'indexed_access'
        readonly base: FieldExpr
        readonly indexKind: 'paren' | 'brace'
        readonly indexExprs: readonly FieldExpr[]
        readonly trailingSegments: ReadonlyArray< | { readonly kind: 'static', readonly name: string, readonly range: Range }
        | { readonly kind: 'dynamic', readonly keyExpr: FieldExpr, readonly keyVarName?: string, readonly keyRange: Range }
        | { readonly kind: 'index', readonly indexKind: 'paren' | 'brace', readonly indexExprs: readonly FieldExpr[], readonly range: Range }>
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'struct_literal'
        readonly originalCall?: FieldCallExpr
        readonly shape: StructLiteralShape
        readonly operands: readonly StructLiteralOperand[]
        readonly shapeReason?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'struct_conversion'
        readonly originalCall?: FieldCallExpr
        readonly valueExpr: FieldExpr
        readonly reason: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'isfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'fieldnames'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'rmfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalKeys?: readonly KeyLiteralItem[]
        readonly dynamicKey?: FieldExpr
        readonly keyVarName?: string
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'setfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalPath?: readonly KeyLiteralItem[]
        readonly valueExpr?: FieldExpr
        readonly isDynamicOrIndexed: boolean
        readonly dynamicReason?: string
        readonly keyVarNames: readonly string[]
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'getfield'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly literalPath?: readonly KeyLiteralItem[]
        readonly isDynamicOrIndexed: boolean
        readonly dynamicReason?: string
        readonly keyVarNames: readonly string[]
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'orderfields'
        readonly originalCall?: FieldCallExpr
        readonly base: FieldExpr
        readonly allArgs: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | FieldCallExpr
    | {
        readonly kind: 'anonymous_func'
        readonly params: readonly string[]
        readonly bodyExpr: FieldExpr
        readonly capturedVars: readonly string[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'short_circuit'
        readonly operator: '&&' | '||' | '&' | '|'
        readonly evaluationContext: 'conditional' | 'value'
        readonly operands: readonly FieldExpr[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'unary_not'
        readonly operand: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'composite'
        readonly subExprs: readonly FieldExpr[]
        readonly isProvenNonCellScalar: boolean
        readonly transpose?: boolean
        readonly arithmetic?: readonly string[]
        readonly relational?: readonly string[]
        readonly integerRange?: { readonly start: number, readonly step: number, readonly end: number }
        readonly matrixShape?: { readonly rows: number, readonly columns: number }
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'name_value_arg'
        readonly name: string
        readonly nameRange: Range
        readonly valueExpr: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'unsupported'
        readonly reason: string
        readonly range: Range
        readonly rawText: string
    }

export type AssignLhsTarget =
    | { readonly kind: 'discard', readonly range: Range }
    | { readonly kind: 'var', readonly name: string, readonly range: Range }
    | {
        readonly kind: 'dotted'
        readonly rootName: string
        readonly path: readonly string[]
        readonly componentRanges: readonly Range[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'dynamic_field'
        readonly rootName: string
        readonly staticPrefix: readonly string[]
        readonly staticPrefixRanges: readonly Range[]
        readonly keyExpr: FieldExpr
        readonly keyVarName?: string
        readonly keyRange: Range
        readonly trailingStatic: readonly string[]
        readonly trailingExprs?: readonly FieldExpr[]
        readonly hasTrailingDynamicOrIndex?: boolean
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'indexed'
        readonly rootName: string
        readonly staticPrefix: readonly string[]
        readonly indexKind: 'paren' | 'brace'
        readonly indexExprs: readonly FieldExpr[]
        readonly hasTrailingDynamic: boolean
        readonly trailingStatic: readonly string[]
        readonly componentRanges: readonly Range[]
        readonly range: Range
        readonly rawText: string
    }
    | { readonly kind: 'unsupported', readonly reason: string, readonly range: Range, readonly rawText: string }

export type FieldStmt =
    | {
        readonly kind: 'assign'
        readonly lhs: AssignLhsTarget
        readonly rhs: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'multi_assign'
        readonly targets: readonly AssignLhsTarget[]
        readonly rhs: FieldExpr
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'expr'
        readonly expr: FieldExpr
        readonly range: Range
    }
    | {
        readonly kind: 'branch'
        readonly branchKind: 'if' | 'switch'
        readonly switchExpr?: FieldExpr
        readonly branches: ReadonlyArray<{
            readonly condExpr?: FieldExpr
            readonly isEmptyPersistentGuard?: string
            readonly body: readonly FieldStmt[]
        }>
        readonly hasElseOrOtherwise: boolean
        readonly range: Range
    }
    | {
        readonly kind: 'loop'
        readonly loopKind: 'for' | 'while'
        readonly isParfor?: boolean
        readonly loopVar?: string
        readonly iterOrCondExpr?: FieldExpr
        readonly body: readonly FieldStmt[]
        readonly range: Range
    }
    | {
        readonly kind: 'struct_merge'
        readonly dstVar: string
        readonly missingNamesOutput?: string
        readonly srcExpr: FieldExpr
        readonly mode: 'fill_missing' | 'overwrite'
        readonly requiredBuiltins: readonly string[]
        readonly fallbackStmts: readonly FieldStmt[]
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'try_catch'
        readonly tryBody: readonly FieldStmt[]
        readonly catchVar?: string
        readonly catchBody: readonly FieldStmt[]
        readonly range: Range
    }
    | { readonly kind: 'return', readonly range: Range }
    | { readonly kind: 'break', readonly range: Range }
    | { readonly kind: 'continue', readonly range: Range }
    | {
        readonly kind: 'clear'
        readonly targets: readonly string[] | 'all'
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'bare_load'
        readonly range: Range
        readonly rawText: string
    }
    | {
        readonly kind: 'syntax_error'
        readonly issue: FieldSyntaxIssue
    }

export interface PersistentVarClassification {
    readonly name: string
    readonly mode: 'init_once' | 'mutated'
    readonly guardVar?: string
    readonly argDependent?: boolean
}

export interface NameValueFieldDeclIR {
    readonly fieldName: string
    readonly fieldRange: Range
    readonly rootRange: Range
    readonly fullRange: Range
    readonly hasDefault: boolean
    readonly defaultExpr?: FieldExpr
}

export interface NameValueStructParamIR {
    readonly paramName: string
    readonly paramIndex: number
    readonly fields: readonly NameValueFieldDeclIR[]
    readonly classPropertyExpansions: ReadonlyArray<{ readonly className: string, readonly range: Range }>
}

export interface PositionalParamDefaultIR {
    readonly paramName: string
    readonly paramIndex: number
    readonly range: Range
    readonly defaultExpr: FieldExpr
}

export type KeyTargetSpec =
    | { readonly paramIndex: number, readonly prefix: readonly string[] }
    | 'ambiguous'

export interface ScopeFieldIR {
    readonly scopeKey: string
    readonly fileKey: string
    readonly qualifiedName: string
    readonly shortName: string
    readonly uri: string
    readonly scope: MatlabGlobalScopeInfo | MatlabFunctionScopeInfo
    readonly parentScopeKey: string | null
    readonly parentFunctionScopes: readonly MatlabFunctionScopeInfo[]
    readonly importTable: ScopeImportTable
    readonly range: Range
    readonly isScriptGlobal: boolean
    readonly isPrimaryFunction: boolean
    readonly isClassMethod: boolean
    readonly isStaticMethod: boolean
    readonly isConstructor: boolean
    readonly inputParams: ReadonlyArray<string | null>
    readonly inputParamRanges: ReadonlyArray<Range | null>
    readonly outputParams: ReadonlyArray<string | null>
    readonly outputParamRanges: ReadonlyArray<Range | null>
    readonly hasVarargin: boolean
    readonly hasVarargout: boolean
    readonly hasRepeatingArgs: boolean
    readonly firstRepeatingParamIndex: number | null
    readonly nameValueParams: readonly NameValueStructParamIR[]
    readonly positionalParamDefaults: readonly PositionalParamDefaultIR[]
    readonly persistentVars: ReadonlySet<string>
    readonly globalVars: ReadonlySet<string>
    readonly localFunctionNames: ReadonlySet<string>
    readonly nestedFunctionNames: ReadonlySet<string>
    readonly localVarNames: ReadonlySet<string>
    readonly shadowedBuiltins: ReadonlySet<string>
    readonly hasWildcardImport: boolean
    readonly nestedMutatedVars: ReadonlySet<string>
    readonly nestedSharedVars: ReadonlySet<string>
    readonly keyParamIndices: readonly number[]
    readonly keyTargetSpecByKeyParam: ReadonlyMap<number, KeyTargetSpec>
    readonly keyListParamIndices: readonly number[]
    readonly keyListTargetSpecByParam: ReadonlyMap<number, KeyTargetSpec>
    readonly nonStructDeclRanges: readonly Range[]
    readonly statements: readonly FieldStmt[]
    readonly hasSerialLoop: boolean
    readonly syntaxIssues: readonly FieldSyntaxIssue[]
}

export interface BoundScopeFieldIR extends ScopeFieldIR {
    readonly persistentClassifications: ReadonlyMap<string, PersistentVarClassification>
    readonly hasSelfWorkspaceMutation: boolean
    readonly hasCallerWorkspaceMutation: boolean
    readonly hasBaseWorkspaceMutation: boolean
}

export interface FileFieldPathIR {
    readonly uri: string
    readonly canonicalKey: string
    readonly codeInfo: MatlabCodeInfo
    readonly sourceIndex: SourceIndex
    readonly scopes: readonly ScopeFieldIR[]
    readonly scopesByKey: ReadonlyMap<string, ScopeFieldIR>
    readonly dynamicDispatch: FileDynamicDispatchAnalysis
    readonly syntaxIssues: readonly FieldSyntaxIssue[]
}

export type FieldCallTarget<TScope extends ScopeFieldIR = ScopeFieldIR> = TScope | 'external' | 'ambiguous' | 'unavailable'
