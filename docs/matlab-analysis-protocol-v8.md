# MATLAB Analysis Protocol v8

## Overview

Custom MATLAB semantic analysis requests (`matlab/querySymbols` and the paired analysis/mutation endpoints) require exact protocol negotiation on `experimental.matlabAnalysisProtocol`:

```json
{
  "experimental": {
    "matlabAnalysisProtocol": {
      "version": 8
    }
  }
}
```

Both the client (Serena) and the server (`MATLAB-language-server`) accept and advertise only version `8`. Earlier versions (`1`–`7`), future/unknown versions (`9`, etc.), extra keys, and malformed values fail initialization with `InvalidParams` (`{ "retry": false }`). Standard LSP clients that omit `experimental.matlabAnalysisProtocol` initialize normally for standard LSP features and receive `InvalidRequest` for custom `matlab/*` methods.

No backwards-compatible v7 wire translator, alias, or fallback is supported. `matlab/outgoingCallsWithStatus` is removed from the server (yielding JSON-RPC `MethodNotFound`, `-32601`) and replaced by `matlab/resolveOutgoingCalls`. Both repositories must be released and installed as a matched v8 pair.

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
  - `ImplementationTargetV7`: `{ "kind": "entity", "entityId": string }` **or** `{ "kind": "external", "externalTarget": { "qualifiedName": string, "uri"?: string, "fsPath"?: string, "kind"?: ExternalKind } }`.
  - `status: "complete"` — exact keys: `status`, `target`, `implementationIds`, `entities`, `sources`, `failedFiles: []`, `skippedFiles: []`, `unresolvedSuperclasses: []`, `cycles: []` (`reason` forbidden).
  - `status: "partial"` — exact keys: `status`, `target`, `reason` (non-empty), `implementationIds`, `entities`, `sources`, `failedFiles`, `skippedFiles`, `unresolvedSuperclasses`, `cycles`.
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

### Other Custom Methods

Mutation endpoints retain their current declared `retryOnContentModified` behavior.

## Paired Release Verification

Shared test vectors live in `tests/fixtures/matlab-source-revision-v8.json` and `tests/fixtures/matlab-navigation-v8.json`. Before releasing either repository, execute the paired release gate from Serena (`scripts/verify_matlab_contract.py --server-repo <path-to-MATLAB-language-server> [--receipt <path>]`), which requires clean committed trees, builds the selected server bundle (`npm run package`), hashes the exact built `out/index.js` artifact, validates both checkout SHAs and lockfile hashes before and after test execution, and runs all thirteen required paired tests with zero skips permitted:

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
12. Real stdio authoritative outgoing-calls v8 contract (`test_runtime_matlab_outgoing_calls_contract`).
13. Real stdio outgoing-calls consistency and attempt-budget contract (`test_runtime_matlab_outgoing_calls_consistency_and_attempt_budget`).
