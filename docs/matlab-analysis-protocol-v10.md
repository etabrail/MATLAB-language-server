# MATLAB Analysis Protocol v10

## Overview

Custom MATLAB semantic analysis requests (`matlab/querySymbols` and the paired analysis/mutation endpoints) require exact protocol negotiation on `experimental.matlabAnalysisProtocol`:

```json
{
  "experimental": {
    "matlabAnalysisProtocol": {
      "version": 10
    }
  }
}
```

Serena and the server accept only the exact version 10 object above. Other versions, extra keys and malformed values fail initialization with `InvalidParams` (`{ "retry": false }`). Standard clients can omit `experimental.matlabAnalysisProtocol` to use standard LSP features. They receive `InvalidRequest` for custom `matlab/*` methods.

Install both repositories as a matched pair. The server provides no translation, aliases or downgrade path. Standard LSP rename is independent of custom mutation planning.

## Verified External Targets & Ambiguity Candidates

Every verified `externalTarget` emitted across `matlab/definitionWithStatus`, `matlab/resolveImplementations`, `matlab/resolveOutgoingCalls`, and ambiguity candidate lists uses one closed discriminated union keyed by `origin`:

| `origin` | Exact Allowed Keys | Allowed `kind` Values & Evidence |
| --- | --- | --- |
| `"file"` | `origin`, `qualifiedName`, `kind`, `uri` | `"class"`, `"function"`, `"method"`, `"property"`, `"event"`, `"script"`, `"unknown"`. Requires a canonical absolute `file://` URI outside all configured workspace roots (no query, fragment, `..` traversal, or `fsPath`). Native filesystem paths are derived locally only where needed (e.g., MATLAB help). |
| `"metadata"` | `origin`, `qualifiedName`, `kind` | `"class"`, `"method"`, `"property"`. Requires a positive MATLAB class or member metadata lookup. Inherited members use their defining class and never attach a subclass file URI. |
| `"builtin"` | `origin`, `qualifiedName`, `kind` | `"builtin"` only. Requires positive MATLAB built-in confirmation (`exist(name, 'builtin') == 5`); file extensions (such as `.mexw64`) never establish built-in identity. |

Strict invariants enforced by both endpoints:

- `qualifiedName` must be a non-blank string; `null` values, extra keys, legacy untagged records, and `fsPath` are rejected fail-closed as protocol errors.
- Known workspace membership takes precedence over file extension and external metadata. Non-`.m` files inside the workspace (such as workspace `.mexw64` binaries) are never classified as external: declaration lookup returns `status: "unsupported"` and outgoing calls emit an explicit unresolved site with `issue: "unverified_target"` and `status: "partial"` while preserving all independently verified calls.
- For external outgoing-call edges, `targetKind` must equal `externalTarget.kind`, property/event targets are non-callable, and `"unknown"` is permitted only for file-backed external targets.
- Ambiguity candidates in `matlab/definitionWithStatus` and unresolved outgoing-call sites use a closed three-variant union:
  - `{ "kind": "local", "label": string, "entityId": string }` (backed by a verified local entity and source record)
  - `{ "kind": "external", "label": string, "externalTarget": ExternalTarget }` (backed by a verified external target)
  - `{ "kind": "label", "label": string }` (display label only; creates no entity or source record and is never emitted as a resolved call edge)
- External identity grouping on both sides uses `(origin, qualifiedName, kind, canonicalFileKey(uri) | null)`. Serena's outgoing-calls renderer reports `external_callees_count` when `include_external=False`, includes `origin`, `qualified_name`, `kind`, optional `uri` (for `origin: "file"` only), and per-site `expression`, `range`, `edge_kind`, and `is_virtual_dispatch` when `include_external=True`, and formats pathless metadata declaration messages without inventing file locations.

## Exact Source Revision Records (`matlab/querySymbols`)

Every emitted `sources` entry in a `matlab/querySymbols` response matches one of two closed-key variants discriminated by `lifecycleState`. The set of `sources` URIs matches the set of emitted `symbols` URIs 1-to-1.

### Open Document Record

Exact allowed keys: `uri`, `lifecycleState`, `openVersion`, `textUtf8Sha256`.

| Field | Type & Constraints |
| --- | --- |
| `uri` | Required non-empty canonical `file://` URI string |
| `lifecycleState` | Required literal `"open"` |
| `openVersion` | Required signed 32-bit LSP integer (`-2147483648` to `2147483647`; `0` is valid; booleans, fractions, strings, `null`, and out-of-range values are rejected) |
| `textUtf8Sha256` | Required 64-character lowercase hexadecimal SHA-256 digest of the exact indexed LSP document text encoded as UTF-8 **before** BOM or newline normalization |
| `rawByteSha256` | **Forbidden** |

### Closed Disk-File Record

Exact allowed keys: `uri`, `lifecycleState`, `rawByteSha256`.

| Field | Type & Constraints |
| --- | --- |
| `uri` | Required non-empty canonical `file://` URI string |
| `lifecycleState` | Required literal `"closed"` |
| `rawByteSha256` | Required 64-character lowercase hexadecimal SHA-256 digest of the exact raw bytes read from disk during analysis (including any leading UTF-8 BOM and original line endings) |
| `openVersion` | **Forbidden** |
| `textUtf8Sha256` | **Forbidden** |

### Strict Shape Enforcement

Missing fields, explicit `null` values, mixed open/closed fields, obsolete open-record `rawByteSha256`, and unknown extra keys are protocol errors and must be rejected fail-closed.

## Digest Semantics and Coordinate System

- `textUtf8Sha256` proves agreement with the exact LSP document string sent by the client at `openVersion`. Normalization happens only after the digest matches.
- `rawByteSha256` proves agreement with the exact bytes on disk that produced the parsed AST. Closed-file consumers verify the raw bytes once, decode that exact byte sequence strictly as UTF-8 (rejecting invalid UTF-8 rather than guessing encodings), strip at most one leading UTF-8 BOM (`U+FEFF`), and normalize `\r\n` and `\r` to `\n` to match MATLAB analysis coordinates.
- Symbol `range` and `selectionRange` columns are 0-based UTF-16 code-unit offsets over the BOM-stripped, LF-normalized MATLAB analysis view. Clients applying local edits to a verified live buffer map analysis UTF-16 columns to native string columns and re-apply any stripped line-zero BOM offset while preserving the buffer's BOM and line-ending policy.

## Unavailable or Unverified Server Sources

Before constructing catalog nodes, symbol IDs, root IDs, child links, or logical `@Class` links, `MatlabSymbolCatalog` requires every included entry to have:

1. Successful indexed `CodeInfo` (`status === 'ok'`).
2. A valid 64-character lowercase hex digest committed with that parse.
3. For an `open` entry, valid signed 32-bit `indexedOpenVersion` and `openVersion` with `indexedOpenVersion === openVersion`.

The server never reconstructs missing evidence by rehashing current disk bytes or current buffer text during a query. Any entry lacking usable committed evidence is omitted completely (no symbols, no `sources` record), its canonical URI is added to `failedFiles`, remaining verified sources are preserved, and the response reports `status: "partial"` (including when no symbols remain). When an external `@Class` method file is excluded, a valid classdef prototype is preserved unlinked so all returned root and child IDs stay closed within `symbols`.

## Attempt Ownership and Retry Policy

### `matlab/querySymbols`

For `matlab/querySymbols`, the server (`SymbolQueryAnalysisSession`) is the sole owner of consistency retries across every custom scope (`file`, logical `@Class` expansion, `directory`, and `workspace`):

- Serena sends at most one `matlab/querySymbols` wire request for any locally admitted remote query and omits `matlab/querySymbols` from `general.staleRequestSupport.retryOnContentModified`.
- The server executes an initial analysis attempt and, when an invalidation signal occurs (closed-file indexing returns `stale` or the final snapshot/evidence freshness check fails), performs at most one fresh retry (two server attempts total).
- Within each attempt, evidence capture, catalog execution, and final connection/freshness verification execute synchronously with no intervening `await`.
- If the second server attempt is also invalidated, the server responds with `LSPErrorCodes.ContentModified` (`-32801`) and Serena maps that response directly to an explicit `partial` result preserving query metadata (`scope_kind`, `view`, `depth`) and a descriptive reason.

### `matlab/fieldPathUsagesWithStatus` and `matlab/structShapeWithStatus`

`matlab/fieldPathUsagesWithStatus` and `matlab/structShapeWithStatus` use the same single-request, server-owned attempt budget:

- Serena sends at most one wire request for any locally admitted operation and omits both methods from `general.staleRequestSupport.retryOnContentModified`. Local precondition failures send zero custom requests.
- The server (`FieldPathProvider`) owns preparation, snapshot capture, retry, and final freshness validation, executing an initial attempt and at most one retry (two server attempts total).
- If both attempts are invalidated, the server responds with `LSPErrorCodes.ContentModified` (`-32801`), and Serena maps only that terminal `ContentModified` error to an explicit coherent empty `partial` result with `query=None`, every category marked `partial`, and the validated `max_depth` preserved for struct-shape requests.
- All other preparation, protocol, cancellation, timeout, and server-termination errors retain their existing error behavior and original causes.
- Successful and server-supplied partial wire schemas remain strict and unchanged.

### `matlab/definitionWithStatus` and `matlab/referencesWithStatus`

`matlab/definitionWithStatus` and `matlab/referencesWithStatus` adopt source-bound authoritative contracts and the single-request, server-owned attempt budget:

- **Zero backward compatibility:** Legacy unbound `{ textDocument, position }` / `{ textDocument, position, context }` requests fail with `InvalidParams` (`-32602`). Legacy location-only responses are rejected fail-closed by the client decoder.
- **Bound position inputs:** Both `matlab/definitionWithStatus` and position-mode `matlab/referencesWithStatus` require `target: { kind: "position", source, position }` carrying an exact `open` (`uri`, `lifecycleState: "open"`, `openVersion`, `textUtf8Sha256`) or `closed` (`uri`, `lifecycleState: "closed"`, `rawByteSha256`) source record. Closed inputs remain closed and never trigger synthetic `didOpen`. Stale bound inputs or observed bound-input lifecycle transitions fail terminally with `ContentModified` (`-32801`) with zero retries.
- **Named reference selection:** Name-mode `matlab/referencesWithStatus` accepts `target: { kind: "name", uri, selector }` using exact/suffix structured selectors (`namePath` or `qualifiedName`, preserving `overloadIndex` and opaque dotted segments). Selection runs inside each server attempt with structured exact-match tiebreak. Malformed selectors fail with `InvalidParams`; missing, ambiguous, or incomplete scopes fail with `RequestFailed` (`-32803`) carrying closed `data.reason` values `target_not_found`, `target_ambiguous`, or `target_incomplete` (never returning a complete empty reference result).
- **Authoritative entity and source tables:** Responses return closed-key `entities` (`symbol`, `binding`, `file`, `section`) and `sources` tables with 1-to-1 closure against every returned `declarationIds` / `targetEntityId` / `occurrences` / local ambiguity candidate.
  - `matlab/definitionWithStatus` returns an ordered, non-empty `declarationIds` array (retaining multiple valid writes/definitions while putting the server-selected primary entity first, preferring concrete `@Class/method.m` implementations over linked prototypes).
  - `matlab/referencesWithStatus` returns `targetEntityId`, `symbolScope`, and `occurrences` carrying `{ uri, range, source, isDeclaration, owner }`, where `owner` is chosen in priority order (deepest enclosing callable -> explicit script section -> enclosing class -> actual file for proven top-level code) or emitted explicitly as `{ kind: "unresolved", reason }` (making coverage `partial`, never inventing a synthetic file owner).
- **Shared two-attempt consistency budget:** Serena sends one wire RPC per operation and omits both methods from `general.staleRequestSupport.retryOnContentModified`. `MatlabNavigationSession` tracks semantic dependencies (pinned `CodeInfo` identity, `@Class` aggregate & sibling membership, path/resolver epochs, and established MATLAB session revision) across all analysis branches and delegated resolvers, executing at most two attempts per request (attempt 1 + at most one fresh retry after non-input consistency invalidation). Lazy indexing of an unread dependency pins on first load without self-invalidating. Second invalidation fails terminally with `ContentModified` (`-32801`); non-retryable errors retain their original error code and cause without consuming a retry.

### `matlab/resolveImplementations` (Protocol v7)

In protocol v7, `matlab/resolveImplementations` replaces the deleted `matlab/implementationsWithStatus` endpoint with an authoritative, source-bound, entity-returning contract owned by `MatlabNavigationSession`:

- **Zero backward compatibility:** `matlab/implementationsWithStatus` is removed from server routing (`MethodNotFound`, `-32601`) and omitted from `general.staleRequestSupport.retryOnContentModified`. Standard LSP `textDocument/implementation` remains separate for non-custom editors and is never used as a fallback by Serena.
- **Request (`ImplementationsV7Params`):** Closed-key object with exact key `["target"]`:
  - Bound position target: `{ "target": { "kind": "position", "source": OpenSourceRecord | ClosedSourceRecord, "position": { "line": int, "character": int } } }`.
  - File-scoped named target: `{ "target": { "kind": "name", "uri": "file://...", "selector": NamedNavigationSelector } }`.
  - Bare `{ textDocument, position }`, missing keys, null fields, or extra keys fail with `InvalidParams` (`-32602`).
  - Named selection failures fail with `RequestFailed` (`-32803`) and closed `error.data` (`target_not_found`, `target_ambiguous`, `target_incomplete`). Concurrent mutations observed during named selection invalidate the attempt for the single consistency retry before propagating a selection error.
- **Response (`ImplementationsV7Result`):** Closed-key union discriminated by `status`:
  - `ImplementationTargetV7`: `{ "kind": "entity", "entityId": string }` **or** `{ "kind": "external", "externalTarget": ExternalTarget }`.
  - `status: "complete"` — exact keys: `status`, `target`, `implementationIds`, `entities`, `sources`, `failedFiles: []`, `skippedFiles: []`, `unresolvedSuperclasses: []`, `cycles: []` (`reason` forbidden).
  - `status: "partial"` — two closed variants:
    - Target-verified: exact keys `status`, `target`, `reason` (non-empty), `implementationIds`, `entities`, `sources`, `failedFiles`, `skippedFiles`, `unresolvedSuperclasses`, `cycles`.
    - Targetless (failed selected superclass metadata lookup): exact keys `status`, `reason` (non-empty), `implementationIds: []`, `entities: []`, `sources: []`, `failedFiles`, `skippedFiles`, `unresolvedSuperclasses` (non-empty), `cycles`. Explicit `"target": null` is forbidden.
  - `status: "unsupported"` — exact keys:
    - Targetless: `status`, `reason`, `implementationIds: []`, `entities: []`, `sources: []`, `failedFiles`, `skippedFiles`, `unresolvedSuperclasses`, `cycles`.
    - Target-verified: same plus `target`, where `entities`/`sources` contain only the target entity (if `target.kind === "entity"`) or are empty (if `target.kind === "external"`).
- **Target provenance & closure invariants:**
  - Local vs. external target provenance is decided by configured workspace folder containment (`WorkspaceIndexer.getWorkspaceFolderUris()`) and metadata provenance. Any target inside configured workspace folders (even if ignored or excluded from `eligibleFileKeys`) retains `target.kind === "entity"` so the client admission gate refuses ignored/disallowed local targets with `ValueError`. Targets outside all configured workspace folders (e.g., external superclasses or on-path external files) emit `target.kind === "external"` while preserving admitted local workspace implementations.
  - Every `implementationIds[i]` is unique, exists in `entities`, and has `entityKind === "symbol"` (unmatched or ambiguous sites are omitted and mark coverage `partial`; variable `binding` entities are never synthesized).
  - Local `target` (`target.kind === "entity"`) has `entityKind === "symbol"` for `complete` and `partial`, and `entityKind` in `{"symbol", "section", "file"}` for target-verified `unsupported`.
  - `entities` matches referenced IDs (`implementationIds` ∪ `{target.entityId}`) 1-to-1; `sources` matches the distinct URIs of `entities` 1-to-1.
  - `unresolvedSuperclasses[i]` has exact keys `["subclassUri", "subclassName", "superclassName", "reason"]`; `cycles[i]` has exact keys `["classes", "uris"]` (`uris.length` may be `< classes.length` when a cycle includes external classes).
- **Single-RPC, two-attempt server ownership:**
  - Serena sends zero RPCs when `index_workspace` is disabled locally, and sends at most one `matlab/resolveImplementations` RPC for any locally admitted lookup (omitting `matlab/resolveImplementations` from `retryOnContentModified`).
  - Closed files remain closed.
  - `evaluateImplementationsSingleAttempt` performs zero internal snapshot checks or retries; `MatlabNavigationSession` runs one unified final consistency check on every exit path strictly ordered as (1) live bound source (`BoundInputStaleError` -> immediate terminal `ContentModified`, 0 retries), (2) `NavigationReadTracker.checkConsistency()`, and (3) `isWorkspaceAnalysisSnapshotUnchanged`. Benign dependency mutations permit at most one fresh retry (2 attempts total); repeated invalidation returns terminal `ContentModified` (`-32801`).

### `matlab/resolveOutgoingCalls` (Protocol v8)

In protocol v8, `matlab/resolveOutgoingCalls` replaces the deleted `matlab/outgoingCallsWithStatus` endpoint with an authoritative, site-preserving, source-verified depth-1 outgoing call contract owned by `MatlabNavigationSession`:

- **Zero backward compatibility:** `matlab/outgoingCallsWithStatus` is removed from server routing (`MethodNotFound`, `-32601`) and omitted from `general.staleRequestSupport.retryOnContentModified`. Standard LSP `callHierarchy/outgoingCalls` remains independent and is never used as a fallback.
- **Request (`OutgoingParams`):** Closed-key object with exact key `["target"]`:
  - File-scoped named target: `{ "target": { "kind": "name", "uri": "file://...", "selector": NamedNavigationSelector } }`.
  - Source-bound script target: `{ "target": { "kind": "script", "source": OpenSourceRecord | ClosedSourceRecord } }`.
  - Position targets, legacy `{ textDocument, position }` payloads, missing keys, null fields, or extra keys fail with `InvalidParams` (`-32602`) before acquiring MATLAB.
  - Named selection failures fail with `RequestFailed` (`-32803`) and closed `error.data` (`target_not_found`, `target_ambiguous`, `target_incomplete`).
- **Response (`OutgoingResult`):** Closed-key union discriminated by `status`:
  - `status: "complete"` — `callerId`, `callerKind`, optional `prototypeId`, `sites` (resolved only), `entities`, `sources` (`reason` forbidden).
  - `status: "partial"` — same plus non-empty `reason`; retains resolved and unresolved `sites` (including explicit `unverified_target` for lost local resolutions).
  - `status: "unsupported"` — non-empty `reason` and empty `sites: []`, `entities: []`, `sources: []`.
- **Site & closure invariants:**
  - `callerId` identifies the physical executable symbol or proven script file; `prototypeId` is included only for a distinct, linked `@Class` method prototype; all site ranges use the physical caller's 0-based UTF-16 coordinates.
  - Every local `CallTarget` edge points to a verified callable symbol (`symbol`) or proven script (`file`), never a `binding`, `section`, or unknown local target.
  - Sites are deterministically ordered by `(range.start, range.end, expression)`. Identical edges at the same occurrence are deduplicated keeping first arrival order; distinct edge kinds, targets, and virtual flags are preserved; a failed proof at an occurrence cannot be overwritten by a resolved branch.
  - `entities` matches the exact set of referenced IDs (`callerId`, optional `prototypeId`, resolved local edges, local unresolved candidates); `sources` matches the distinct local entity URIs 1-to-1.
- **Single-RPC, two-attempt server ownership:**
  - Supports both `MATLAB.indexWorkspace: true` and `false` without triggering a full workspace scan; closed files remain closed.
  - Serena sends zero RPCs for locally rejected inputs and at most one `matlab/resolveOutgoingCalls` RPC for an admitted lookup (never sending a preliminary `matlab/querySymbols` and omitting `matlab/resolveOutgoingCalls` from `retryOnContentModified`).
  - `MatlabNavigationSession` owns the 2-attempt budget and final consistency check: working-directory recheck (when used for relative subfolder `run`), live bound-source check (for bound scripts; terminal `ContentModified` on attempt 1 taking priority over dependency invalidations), and synchronous `NavigationReadTracker.checkConsistency()` after the last `await`.

### `matlab/planMutation`

Serena sends one planning request for an admitted operation. Named operations send a structured selector with the exact source revision. They do not need a preliminary `matlab/querySymbols` request. A caller that already selected a position supplies the source from which it derived that position.

| Operation | Exact request keys | Target rules |
| --- | --- | --- |
| `rename` | `operation`, `target`, `newName` | A non-blank string specifies the new name. Reference analysis includes declarations. |
| `safeDelete` | `operation`, `target` | Reference analysis excludes declarations from the set of blocking references. |

A name target has exactly `kind: "name"`, `source` and `selector`. Use the structured navigation selector with `exact` or `suffix` matching. Selection runs in the specified physical file. The resolved declarations must identify the selected symbol. A missing, ambiguous or incomplete selection returns `RequestFailed` with `data.reason` set to `target_not_found`, `target_ambiguous` or `target_incomplete`. The client never substitutes a position for a failed name lookup.

A position target has exactly `kind: "position"`, `source` and `position`. Positions use the UTF-16 coordinates defined above. Both target forms use the exact open or closed source records. A bare document and position, unknown keys, an invalid operation, or a missing or misplaced `newName` returns `InvalidParams`.

The server verifies the live source and indexed parse before selection. It leaves closed files closed. If an editor opens and closes a target during preparation, the request fails even when the bytes are unchanged. It verifies the source again after planning and before returning a token. A change to the bound input ends the request with `ContentModified` (`-32801`), even if a dependency also changed. A dependency change alone permits one new server attempt. A second invalidation returns `ContentModified`. Serena excludes this method from `retryOnContentModified`.

Only `status: "complete"` authorizes a plan. It requires a nonempty `workspaceEdit.documentChanges` and a `planToken` containing exactly `planId`, `editDigest` and `touchedFileHashes`. A safe-delete result also reports `canDelete`, which is true only for a complete plan. A refusal gives a `reason` and omits the edit and token. The result can give rename collisions or blocking references for a deletion.

### Plan validation and synchronization

Serena copies the plan before it parses the edit. It computes `editDigest` from the same copy it will apply. The digest is the lowercase SHA-256 of the UTF-8 JSON representation of `workspaceEdit`. Sort object keys recursively, preserve array order, and omit whitespace between tokens. Encode Unicode characters directly except where JSON requires escaping. A digest mismatch stops the transaction before the validation request.

Before writing, Serena reserves the affected paths and rejects conflicts with open buffers. It sends `matlab/validatePlanFreshness` with exactly `planId` and `editDigest`. The server checks that the plan remains active after the disk scan. It rejects expired or revoked plans. A fresh result identifies the same plan in `sealedPlanId`. A stale result stops the transaction. Serena checks touched file hashes before writing and reports the resulting changes through `matlab/syncAfterWorkspaceMutation`.

## Paired Release Verification

Shared test vectors live in `tests/fixtures/matlab-source-revision-v10.json` and `tests/fixtures/matlab-navigation-v10.json`. Before releasing either repository, execute the paired release gate from Serena (`scripts/verify_matlab_contract.py --server-repo <path-to-MATLAB-language-server> [--receipt <path>]`), which requires clean committed trees, validates both v10 fixture files and their `protocolVersion === 10`, builds the selected server bundle (`npm run package`), hashes the exact built `out/index.js` artifact, validates both checkout SHAs and lockfile hashes before and after test execution, and runs all 25 required paired tests with zero skips permitted:

1. Built-bundle stdio protocol handshake, routing, and teardown (`test_runtime_matlab_server_bundle_protocol_handshake_and_teardown`).
2. Real TypeScript catalog producer to Python adapter consumer contract (`test_runtime_matlab_real_catalog_producer_through_python_adapter`).
3. Real stdio transport attempt-budget enforcement for symbol queries (`test_runtime_matlab_query_symbols_attempt_budget`).
4. Real stdio transport attempt-budget enforcement for field-path usages (`test_runtime_matlab_field_path_attempt_budget`).
5. Real stdio transport attempt-budget enforcement for struct shape (`test_runtime_matlab_struct_shape_attempt_budget`).
6. Real stdio declaration contract (`test_runtime_matlab_declaration_contract`).
7. Real stdio referencing-symbols and physical-owner contract (`test_runtime_matlab_referencing_symbols_contract`).
8. Real stdio bound navigation input-revision and stale-source rejection contract (`test_runtime_matlab_navigation_input_revision`).
9. Real stdio navigation attempt-budget and consistency contract (`test_runtime_matlab_navigation_attempt_budget`).
10. Real stdio authoritative implementation lookup contract (`test_runtime_matlab_implementations_contract`).
11. Real stdio implementation consistency, race prevention, and attempt-budget contract (`test_runtime_matlab_implementations_consistency_and_attempt_budget`).
12. Real stdio authoritative outgoing-calls contract (`test_runtime_matlab_outgoing_calls_contract`).
13. Real stdio outgoing-calls consistency and attempt-budget contract (`test_runtime_matlab_outgoing_calls_consistency_and_attempt_budget`).
14–23. Real stdio external-target provenance and workspace-precedence matrix (`test_runtime_matlab_external_target[{metadata,workspace_mex,builtin,external_mex,missing}-{on,off}]`).
24. Named rename and source revision checks (`test_runtime_matlab_mutation_planning[rename]`).
25. Safe delete and source revision checks (`test_runtime_matlab_mutation_planning[safeDelete]`).

Release both repositories together only after the paired gate passes with 25/25 executed tests, zero skips, matching HEAD commits, stable lockfiles, and an unchanged bundle SHA-256. Roll back both builds together if operational rollback is needed.
