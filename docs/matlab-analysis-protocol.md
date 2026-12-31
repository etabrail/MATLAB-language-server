# MATLAB Analysis Protocol v56

## Overview

Custom MATLAB semantic analysis requests (`matlab/querySymbols` and the paired analysis/mutation endpoints) require exact protocol negotiation on `experimental.matlabAnalysisProtocol`:

```json
{
  "experimental": {
    "matlabAnalysisProtocol": { "version": 56 }
  }
}
```

Serena and the server require the exact `matlabAnalysisProtocol` object shown above. A different version, an extra key inside that object or a malformed value fails initialization with `InvalidParams` (`{ "retry": false }`). The optional [reference runs capability](#matlabreferenceswithstatus) is a separate key under `experimental`. Standard clients can omit `experimental.matlabAnalysisProtocol` to use standard LSP features. They receive `InvalidRequest` for custom `matlab/*` methods.

Both peers require Node.js `>=26.0.0` with no support for older Node.js releases. The server refuses to start on Node.js 25 or earlier.

Install both repositories as a matched v56 pair. Both sides reject v45, v46, v47, v48, v49, v50, v51, v52, v53, v54 and v55. There is no compatibility mode, translation, alias or downgrade path. Standard LSP rename is independent of custom mutation planning. The server advertises it only to clients that support `workspace.workspaceEdit.documentChanges`. A file or folder move also requires `rename` in `resourceOperations`.

## Revocable read leases

Both peers must advertise `experimental.matlabReadLeases: true` under v56. The Windows x64 server
offers this capability when Node FFI is available. An eligible client can add `readLease: true` to
`matlab/querySymbols` or `matlab/referencesWithStatus`. The server can always return the ordinary result.
An optional top-level `readLease` in the result contains the server PID `pid`, the local `matlabPid`
and a manual-reset Windows event name `event`. Reference leases also include `inputs`, the basenames
of all scanned sources in the synchronized working folder. A targeted file lease covers the queried
file only. Remove the lease field before applying the usual result checks.

Only reuse a complete, admitted answer for the same arguments and session. Check disk changes and
pending edits first. Cover every input, including possible new callers. Send `matlab/workspaceNamespaceChanged`
with an empty object for directory changes without source notifications. This invalidates path results
when a competing file or class directory appears or disappears. With reference deltas enabled,
also send this notification for competing files and directory changes in the same poll as source
events. A typed `Changed` event may preserve a MATLAB-confirmed working-folder path for a
synchronized reference request. The server checks the current closed public declaration, spelling
and competing names after path synchronization. Creation, deletion and path changes invalidate it.

The server signals the event on invalidation and never resets it. Acquire synchronization handles
to the event and both processes. Require all three to remain unsignaled. Discard the lease if a handle
is unavailable, a mutation is pending, the client sent an intervening update, or local coverage changed.
The server tracks path changes through its own path synchronizer. Interactive changes made outside
that synchronizer remain unsupported.

## Symbol selectors

Search and named actions use the same selector grammar. Reject unknown fields on the request, scope, selector and each path segment with `InvalidParams` before analysis. A malformed overload index must never widen a search.

- `namePath` requires a nonempty `segments` array and a `matchMode`. Each segment has a nonempty `name` and an optional nonnegative integer `overloadIndex`.
- `qualifiedName` requires a nonempty `qualifiedPath` and a `matchMode`. It permits an optional `overloadIndex`. If `localSegments` is present, it must contain at least one segment.
- Named actions require `exact` or `suffix` matching and a bound source. Only searches allow `substring`, `anchoredSubstring` and the `all` selector with its optional boolean `topLevelOnly`.
- A workspace scope has only `kind`. File and directory scopes also require an absolute file URI. Apply the same URI checks as for bound sources before normalization. Reject query strings, fragments, malformed escapes, control characters, backslashes and parent traversal. Apply these checks to decoded path components as well. Reject encoded path separators and paths that start with more than one slash after the authority. Only an entire component equal to `..` refers to the parent directory. Names such as `..data` remain subject to the usual workspace, trust and ignore rules. A UNC path uses a named authority, for example `file://server/share/example.m`.

## Verified External Targets & Ambiguity Candidates

Every verified `externalTarget` emitted across `matlab/definitionWithStatus`, `matlab/resolveImplementations`, `matlab/resolveOutgoingCalls`, and ambiguity candidate lists uses one closed discriminated union keyed by `origin`:

| `origin` | Exact Allowed Keys | Allowed `kind` Values & Evidence |
| --- | --- | --- |
| `"file"` | `origin`, `qualifiedName`, `kind`, `uri` | `"class"`, `"function"`, `"method"`, `"property"`, `"event"`, `"script"`, `"unknown"`. Requires a canonical absolute `file://` URI outside all configured workspace roots (no query, fragment, `..` traversal, or `fsPath`). Native filesystem paths are derived locally only where needed (e.g., MATLAB help). |
| `"metadata"` | `origin`, `qualifiedName`, `kind` | `"class"`, `"method"`, `"property"`. Requires a positive MATLAB class or member metadata lookup. Inherited members use their defining class and never attach a subclass file URI. |
| `"builtin"` | `origin`, `qualifiedName`, `kind` | `"builtin"` only. Requires positive MATLAB built-in confirmation (`exist(name, 'builtin') == 5`); file extensions (such as `.mexw64`) never establish built-in identity. |

Strict invariants enforced by both endpoints:

- `qualifiedName` must be a non-blank string; `null` values, extra keys, legacy untagged records, and `fsPath` are rejected fail-closed as protocol errors.
- Known workspace membership takes precedence over file extension and external metadata. Non-`.m` files inside the workspace (such as workspace `.mexw64` binaries) are never classified as external. Declaration lookup returns `status: "unsupported"`. Outgoing calls preserve all independently verified calls and report the unresolved site with `issue: "unverified_target"`. Serena derives partial coverage from that site.
- For external outgoing-call callees, `externalTarget.kind` supplies the target kind directly, property/event targets are non-callable, and `"unknown"` is permitted only for file-backed external targets.
- Ambiguity candidates in `matlab/definitionWithStatus` and unresolved outgoing-call sites use a closed three-variant union:
  - `{ "kind": "local", "label": string, "entityId": string }` (backed by a verified local entity and source record)
  - `{ "kind": "external", "label": string, "externalTarget": ExternalTarget }` (backed by a verified external target)
  - `{ "kind": "label", "label": string }` (display label only; creates no entity or source record and is never emitted as a resolved call edge)
- External identity grouping on both sides uses `(origin, qualifiedName, kind, canonicalFileKey(uri) | null)`. Serena's outgoing-calls renderer reports `external_callees_count` when `include_external=False`, includes `origin`, `qualified_name`, `kind`, optional `uri` (for `origin: "file"` only), and per-site `expression`, `range`, `edge_kind`, and `is_virtual_dispatch` when `include_external=True`, and formats pathless metadata declaration messages without inventing file locations.

### Ambiguity decisions and candidate evidence

Ambiguous definition results and ambiguous outgoing-call sites replace free-text `reason` with a nonempty `ambiguityCodes` array. Codes are distinct and ordered lexically. `candidates` is always present and may be empty; it is evidence, not a requirement for reporting ambiguity.

| Code | Meaning |
| --- | --- |
| `import_scope` | An import rule prevents unique resolution in this scope. |
| `wildcard_import` | More than one wildcard import matches the name or class. |
| `inherited_member` | More than one superclass defines the member. |
| `inherited_property_type` | Superclasses specify different types for the property. |

An ambiguous definition has exactly `status`, `ambiguityCodes`, `candidates`, and `files`. An ambiguous outgoing issue row has exactly `issue: "ambiguous"`, `ambiguityCodes` and `candidates`; each affected site references that row by `issueId`. Other unresolved issue rows keep their own `reason`, and named target selection failure remains `target_ambiguous`.

Serena validates the complete entity and source tables before applying project rules. Excluded local or file-backed external alternatives produce one path-free drop per candidate occurrence. Admitted candidates stay ambiguous even when only one remains, and excluded candidates are never converted to display labels. Serena generates the explanation from the codes after admission and shows at most five visible declaration labels plus the hidden count.

## Source identity and revisions

Each response has at most one source record per canonical file. Check this rule even when two digests match or the caller requests only metadata. Multiple locations can share one record. When a location carries a URI, the string must match that record exactly. Field results reference the record by index. The same file URI rules apply to request scopes and source records.

The server derives the record from the same committed index entry as the parse. The requested file key, entry key, entry URI and parse URI must identify the same file. If the server cannot prove this, it must not publish a revision for that parse.

Serena checks each source table before it filters paths. It rejects duplicate file identities and checks coverage against the returned locations. After applying workspace rules it checks for duplicate admitted paths and checks the submitted revision of any bound source again. A symbol query has no bound source. Each symbol uses its exact admitted snapshot. Verified text can be reused only for that snapshot during the request. A malformed table is a protocol error. Later changes to a valid source cause a stale-source error when Serena verifies its contents.

### Symbol query records

Every `matlab/querySymbols` analyzed response groups reachable symbols under `files: [{ revision, symbols }]`, sorted by indexed `revision.uri`. Each file group has at least one symbol. Wire symbols carry no `uri`: they inherit the physical file identity of their group's `revision`. Logical `@Class` ownership remains in `childIds` and `matchedRootIds`, which may cross file groups while keeping IDs unique across the response.

Every emitted `revision` matches one of two closed-key variants discriminated by `lifecycleState`, with one group per canonical file that owns at least one reachable symbol.

### Open Document Record

Exact allowed keys: `uri`, `lifecycleState`, `openVersion`, `textUtf8Sha256`.

| Field | Type & Constraints |
| --- | --- |
| `uri` | Required non-empty canonical `file://` URI string |
| `lifecycleState` | Required literal `"open"` |
| `openVersion` | Required signed 32-bit LSP integer from `-2147483648` to `2147483647`. Zero is valid. Serena rejects floating-point values including `2.0`, booleans, strings, `null` and out-of-range values. |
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

The server uses only the revision committed with the parse. If a file lacks usable evidence, omit its symbols and file group and report its canonical URI in `failedFiles`. Retain verified results from other files. If an external `@Class` method file is excluded, keep its valid classdef prototype unlinked. Every returned root and child ID must resolve within the response's `files[].symbols`.

## Symbol query coverage

Each `matlab/querySymbols` response echoes the requested `scopeKind` and `view`. The response must have exactly the keys for its outcome.

| Outcome | Required keys in addition to `outcome`, `scopeKind` and `view` |
| --- | --- |
| `analyzed` | `matchedRootIds`, `files`, `failedFiles`, `skippedFiles`, `limitations` |
| `unsupported` | `code` |

An unsupported query uses one of `matlab_unavailable`, `indexing_disabled`, `outside_workspace` or `not_indexed`. These codes identify an unavailable MATLAB session, disabled workspace indexing, a scope outside the workspace or a class file outside the eligible index.

An analyzed query includes all five arrays, even when they are empty. Each diagnostic array contains unique absolute file URIs in canonical order. Report each file in at most one diagnostic array, using the current document version. A file that failed to index belongs in `failedFiles`. A file omitted because of the analysis size limit belongs in `skippedFiles`. The server reports these files within the query scope. A diagnostic alone requires no file group.

The `limitations` array contains distinct codes for conditions independent of file counts.

| Code | Meaning |
| --- | --- |
| `workspace_discovery` | The server could not enumerate all relevant workspace files. |
| `indexing_failed` | Workspace or class folder indexing failed. |
| `indexing_timeout` | The workspace index did not finish within the allotted time. |

Keep detailed error messages and discovery paths on the server. The response carries no `status` or `reason` field.

Serena checks file identities before it filters diagnostics. It retains only project-relative paths admitted for the query scope. Each rejected diagnostic contributes one path-free record with its category and rejection reason. Each category total includes the admitted paths and all rejected records for that category. A workspace search omits matches from additional-only folders by design. Excluded diagnostics from those folders still count.

Serena derives `coverage.status` from the evidence. If all participating providers report unsupported, the result is `unsupported`. Otherwise, any limitation, failed or skipped file, unexpected location drop or unsupported provider makes the result `partial`. Other results are `complete`, including searches with zero matches. The search and overview render one warning. A unique match requires complete coverage.

## Attempt Ownership and Retry Policy

### `matlab/querySymbols`

For `matlab/querySymbols`, the server (`SymbolQueryAnalysisSession`) is the sole owner of consistency retries across every custom scope (`file`, logical `@Class` expansion, `directory`, and `workspace`):

- Serena sends at most one `matlab/querySymbols` wire request for any locally admitted remote query and omits `matlab/querySymbols` from `general.staleRequestSupport.retryOnContentModified`.
- The server executes an initial analysis attempt and, when an invalidation signal occurs (closed-file indexing returns `stale` or the final snapshot/evidence freshness check fails), performs at most one fresh retry (two server attempts total).
- Within each attempt, evidence capture, catalog execution, and final connection/freshness verification execute synchronously with no intervening `await`.
- If the second server attempt is also invalidated, the server responds with `LSPErrorCodes.ContentModified` (`-32801`) and Serena maps that response directly to an explicit `partial` result preserving query metadata (`scope_kind`, `view`, `depth`) and the local limitation `content_modified`. A client request timeout yields `timeout` with the same metadata.


### Source revisions for selected targets

Serena binds the target once, before it sends the request. For a regular expression, the source record and the UTF-16 position come from the same verified view. A scoped search requires the original snapshot of the containing symbol. A named search captures the source of the selected file without a preliminary symbol query. Closed files stay closed. A buffer that Serena holds locally remains a closed file until Serena sends `textDocument/didOpen`.

Every request below requires a `target` object. The table lists the only accepted kinds and the other required request fields.

| Method | Target kinds | Additional fields |
| --- | --- | --- |
| `matlab/definitionWithStatus` | position | None |
| `matlab/referencesWithStatus` | position, name | `includeDeclaration` and `includeImports`, both booleans |
| `matlab/resolveImplementations` | position, name | None |
| `matlab/resolveOutgoingCalls` | name, script | None |
| `matlab/resolveTestImpact` | multi-seed (`sources[]` + `seeds[]`) | `maxDepth` (`0..12`) and `maxNodes` (`1..1024`) |
| `matlab/fieldPathUsagesWithStatus` | position | None |
| `matlab/structShapeWithStatus` | position | `maxDepth` is an integer from 1 to 8. Serena supplies 4 by default. `siteMode` must be `sampled` or `counts`. |
| `matlab/planMutation` | position, name | `operation` and, for rename only, `newName` |

The target has exactly one of these forms. Each `source` is an open or closed record as specified above.

- `{ kind: "position", source, position }` uses a zero-based UTF-16 position.
- `{ kind: "name", source, selector }` uses an exact or suffix name path or qualified name. The selector preserves dotted segments and overload indices.
- `{ kind: "script", source }` selects the entire script.

The server rejects unbound document positions, URI-only names, invalid kinds, malformed fields and extra keys with `InvalidParams` (`-32602`) before it acquires MATLAB. On an unchanged source, a failed selection returns `RequestFailed` (`-32803`) with `data.reason` set to `target_not_found`, `target_ambiguous` or `target_incomplete`.

#### Consistency and retries

The server retains the original source and document lifecycle across both attempts. It validates the live source and committed parse before analysis. It checks the source again before it returns a result, reports a selection failure or decides to retry. If a response includes a source record for the selected file, Serena checks it against the submitted revision.

- A target change ends the request with `ContentModified` (`-32801`). This includes an observed close and reopen with identical text and version. The target check takes priority over a simultaneous dependency change.
- A dependency change permits one new server attempt with fresh tracking. A second invalidation ends the request with `ContentModified`. Cancellation and unrelated failures retain their original errors.
- The server checks for client cancellation before MATLAB startup, between analysis stages and before it returns a result. An active MATLAB operation can finish first. The server discards the attempt without changing the plan registry and returns `RequestCancelled` (`-32800`) without a retry.
- Serena sends one request for an admitted target. It excludes these methods from `retryOnContentModified` and propagates `ContentModified`. A new request requires a new selection.

### Test impact resolution (`matlab/resolveTestImpact`)

`matlab/resolveTestImpact` classifies MATLAB tests and runs bounded reverse test-impact traversal against one consistent workspace snapshot per request.

#### Request schema

Reject unknown keys, explicit `null` values, malformed URIs or selectors, out-of-range bounds, empty `sources` or `seeds`, duplicate canonical file keys in `sources[]`, out-of-range `sourceId`, or unreferenced `sources[]` entries with `InvalidParams` (`-32602`) before acquiring MATLAB.

- `sources`: Non-empty array of unique `NavigationSourceRecord`s (`open` or `closed`), at most one record per canonical file key.
- `seeds`: Non-empty array of `{ kind: "file", sourceId }` or `{ kind: "name", sourceId, selector }`. Each `sourceId` is a 0-based index into `sources[]`, and every `sources[]` entry must be referenced by at least one seed. Named selectors require `namePath` or `qualifiedName` with `exact` or `suffix` match mode.
- `maxDepth`: Required integer in `0..12`.
- `maxNodes`: Required integer in `1..1024`.

#### Response schema

Every response is a closed discriminated union on `outcome` with no `null` values and no unknown keys. Individual seed issues (unresolved name, empty file, multi-match selector, committed parse error or size-skipped seed) populate `seedResults[]`, `gaps[]`, `failedFiles[]` and `skippedFiles[]` instead of throwing `RequestFailed`, so healthy seeds in the same batch still run.

- `outcome: "unsupported"` has exact keys `{ outcome, code }` where `code` is `"matlab_unavailable" | "indexing_disabled"`.
- `outcome: "analyzed"` has exact keys `{ outcome, files, seedResults, selections, visitedSymbolCount, analyzedNonTestCount, gaps, limitations, failedFiles, skippedFiles }`:
  - `files[]`: `{ revision, entities }` groups from `NavigationFileBuilder`, sorted by indexed URI, with response-wide unique entity IDs in strict 1-to-1 closure against every entity ID referenced in `seedResults[]`, `selections[]` and `gaps[]`.
  - `seedResults[]`: Length equals `seeds.length`, ordered by `seedIndex` (`0..seeds.length - 1`), with exact keys `{ seedIndex, rootIds }`.
  - `selections[]`: Required `{ suiteId, kind, runnable, chainIds }` plus `procedure` (required non-empty string iff `kind === "unittest_method"`, forbidden otherwise). `kind` is `"unittest_method" | "unittest_class" | "function_test" | "test_file"`. `runnable` is `false` for abstract or unknown-abstractness `TestCase` owners retained as evidence. `chainIds` must be non-empty, contain distinct entity IDs, and begin with an entity ID present in `seedResults[].rootIds`.
  - `visitedSymbolCount`: Non-negative integer in `len(distinct seedResults[].rootIds)..maxNodes`.
  - `analyzedNonTestCount`: Non-negative integer in `0..visitedSymbolCount` counting visited non-test declarations whose reference analysis ran (`outcome !== "unsupported"`).
  - `gaps[]`: Required `{ stage, code }` plus at most one mutually exclusive anchor: `seedIndex` (`0..seeds.length - 1`, required when `stage === "seed"`), `entityId` (in `files[]`), `uri` (canonical absolute `file://` URI), or no anchor. Gaps are unique by `(stage, code, anchor)`. Wire `reason` is forbidden; Serena derives path-safe explanations from `code` and any admitted anchor. `stage` is `"seed" | "classification" | "references" | "implementations" | "budget"`. `code` is `"unresolved_seed" | "no_symbols_in_file" | "seed_failed" | "seed_skipped_size_limit" | "unsupported_script" | "unknown_class_attribute" | "unknown_member_attribute" | "unresolved_superclass" | "hierarchy_cycle" | "unknown_hierarchy_legality" | "unresolved_function_test_dispatch" | "unsupported_symbol" | "unresolved_candidate" | "unresolved_owner" | "unsupported_implementation" | "unverified_implementation" | "max_depth_reached" | "max_nodes_reached"`.
  - `limitations[]`: Distinct lexically sorted array over `"workspace_discovery" | "release_unavailable" | "unverified_implementation" | "indexing_failed" | "indexing_timeout"`.
  - `failedFiles[]`, `skippedFiles[]`: Disjoint sorted unique canonical absolute `file://` URIs.

The node limit counts distinct symbols. If several seeds select the same symbol, each seed retains its root ID even after the traversal reaches the limit. A seed receives a node-limit gap only if the limit excludes at least one of its roots.

For a `function_test` selection, `suiteId` identifies the file. The last entry in `chainIds` can identify a setup or teardown function. Run the whole file for this selection.

#### Multi-seed consistency and project admission

All submitted `sources[]` are bound upfront in a single multi-source guard. Changing any submitted seed ends the request with `ContentModified` (`-32801`), taking priority over simultaneous dependency invalidation. A dependency change permits at most one retry. Serena keeps `matlab/resolveTestImpact` excluded from `retryOnContentModified`, validates all submitted seed revisions before and after admission, omits excluded roots and selections with path-free coverage gaps, and synthesizes static path-free gap explanations whenever a gap is unanchored or its anchor fails project admission.

### Field usages and struct shape

Both methods require workspace indexing. They use the same source checks and a workspace snapshot for each attempt. A valid partial result reports incomplete coverage. A changed source produces an error, never an empty partial result.

#### Bound field calls and persistent guards

Before applying field semantics, the server resolves each unqualified `struct`, `setfield`, `getfield`, `rmfield`, `orderfields`, `isfield` and `fieldnames` call in its caller scope and current path epoch. An unshadowed MATLAB built-in retains the specialized analysis. A selected workspace helper uses ordinary call evaluation, including its own reads and writes. A selected target whose body is unavailable, including a size-skipped file, remains an unresolved workspace override instead of acquiring built-in semantics. Ambiguous or otherwise unresolved overrides remain conservative. These workspace decisions are attempt-local: the cached file IR retains syntax and local facts only, and a path change selects semantics again without reusing an obsolete target.

Constructor analysis retains every key and value operand in source order, including values paired with dynamic keys. It evaluates each operand once, records reads from both positions and creates named writes only for known valid keys. Constructor scalarity and non-cell proofs use the selected call targets, so a workspace override of a normally non-cell built-in produces the same conservative shape as any other unproven value.

Persistent initialization follows the same bound statements. The server recognizes `isempty` guards and possible early exits from the selected `isempty`, `error`, `rethrow`, `assert` and workspace-helper implementations. A returning override no longer acquires built-in throw semantics merely because of its name. A proven throw inside an eagerly evaluated operand stops the enclosing call, assignment and subsequent operands. Anonymous bodies remain deferred and short-circuit operands remain conditional. Caller and base workspace effects likewise come from the selected call rather than its spelling, while indirect dynamic dispatch retains independent conservative evidence. Definite throws, interrupted writes, conditional exits, shared guards and argument-dependent initialization remain conservative. The wire records and completeness categories are unchanged.

#### Field analysis coverage

Each response has one of two closed forms, selected by `outcome`.

- `unsupported` has exactly `outcome`, a nonempty `reason`, `failedFiles` and `skippedFiles`. Serena uses the requested depth for an unsupported shape.
- `analyzed` has `outcome`, `workspaceScope` set to `closed_world_indexed_workspace`, `query`, `sources`, `coverageCauses`, `unresolvedCandidateCount`, `unresolvedCandidates`, `failedFiles` and `skippedFiles`, plus the fields for the selected method below.

| Method | Additional fields |
| --- | --- |
| `matlab/fieldPathUsagesWithStatus` | `siteContexts`, `producers`, `readers` and `existenceChecks`. Return all confirmed occurrences. |
| `matlab/structShapeWithStatus` | `maxDepth`, `truncatedByDepth` and `fields`. Include `siteContexts` only for `sampled`. Each node has its own `status`. |

Each cause has a distinct `kind` and a nonempty `affects` array of distinct categories. The union of those arrays determines all partial categories before project filtering. An empty union means complete coverage. Each unresolved example carries its closed `kind`, `category`, `expression`, and location; Serena derives the display explanation from `kind`.

- Field usage categories are `producer`, `reader` and `existence_check`. A producer with uncertain field presence can also affect readers and checks.
- Struct shape categories are `produced` and `consumed`. Both reads and existence checks affect consumption.

| Cause kind | Meaning | Categories |
| --- | --- | --- |
| `unresolved_candidates` | The total unresolved count is positive. | All affected categories before sampling |
| `workspace_discovery` | The workspace scan was incomplete. This can occur with no failed or skipped files. | All |
| `failed_files` | At least one workspace file failed to index. | All |
| `skipped_files` | The indexer skipped at least one file. | All |
| `release_unavailable` | The MATLAB release is unknown or older than R2026a, so import resolution could not be verified. | All |
| `field_limit` | The server omitted fields at the shape limit. | Both shape categories |
| `analysis_limit` | Shape traversal or materialization reached an internal limit. | Affected shape categories |
| `analysis_incomplete` | The server could not specialize a local helper. | Consumption |

Compute these effects from the analysis before limiting examples. Do not place expressions, paths or raw discovery errors in the cause list. For example, a field usage query with incomplete workspace discovery and one dynamic read has the following coverage.

```json
{
  "outcome": "analyzed",
  "coverageCauses": [
    {"kind": "workspace_discovery", "affects": ["producer", "reader", "existence_check"]},
    {"kind": "unresolved_candidates", "affects": ["reader"]}
  ],
  "unresolvedCandidateCount": 1
}
```

Both methods count distinct unresolved candidates across the full analysis. The identity of a candidate consists of its URI, kind, category, range (start and end), and expression. A direct finding takes precedence over an unlinked workspace finding with the same identity. Compute coverage before sampling. An omitted candidate can be the only finding that affects a category.

Return the first `min(40, unresolvedCandidateCount)` examples. Put findings from the selected value first. Unlinked accesses and workspace-wide diagnostics follow. These diagnostics include unsupported syntax and scopes where fixed-point analysis did not converge. Within each group, sort by URI, start line, start character, end line, end character, category, kind, and expression. Compare strings by UTF-16 code unit. A file that occurs only in omitted examples has no source record. This limit applies only to unresolved examples. Return all confirmed field usages and apply the separate struct shape limits below.

Serena combines the affected categories with the categories of excluded confirmed occurrences. The result is partial if this union is nonempty. Filtering an unresolved example changes only the example counts. Serena checks the example count before filtering. It keeps all server causes and reports the unresolved total as the sum of omitted, filtered and retained candidates. Excluding a known occurrence increments `filtered_occurrence_count` separately and makes the affected category and the overall result partial. A filtered query returns an unsupported result. Only admitted examples may appear in the answer.

Serena validates the raw `failedFiles` and `skippedFiles` evidence before it applies project rules. It reports only admitted paths. For rejected diagnostics, detailed results give the total in `dropped_diagnostics_count` and group the counts by category and rejection reason in `dropped_diagnostics`. These records contain no paths. They do not count as filtered occurrences or unresolved examples. Filtering a diagnostic does not remove its coverage cause or change an unsupported outcome.

The detailed JSON reports `coverage_causes`, `unresolved_candidate_count`, `unresolved_candidates_omitted`, `unresolved_candidates_filtered`, `unresolved_candidates_retained` and `filtered_occurrence_count`. Each cause includes its affected categories. The complete rendered answer, including any warning, must fit `max_answer_chars`. A warning requires at least eight characters. Short answers give priority to status and counts.

#### Field selection and locations

Both methods return the same `query` structure. The only keys are `sourceId`, `range`, `rootVariable`, `segments`, `enclosingScope` and `origins`. The root variable is a nonempty string. The scope is a string and the origins are an array of strings. Each segment is a nonempty field name. A usage query needs at least one segment. A shape query can select the root with an empty array.

For example, a selection of `radio` in `cfg.radio.channel.gain` has root variable `cfg` and segments `["radio"]`. Selecting `gain` in `isfield(cfg.radio, 'gain')` gives root variable `cfg` and segments `["radio", "gain"]`. The range covers only `gain`. Serena joins the segments with dots for display. Detailed answers use `query.segments` for both methods. Their `query` object and every admitted unresolved example include the zero-based start `line` and UTF-16 `character`; summary target labels omit coordinates.

Each analyzed response includes a source table. Field usages and sampled shapes also include a site context table. Build the tables after applying the sampling and field limits. IDs are zero-based indices local to the response. Reject unused or duplicate entries and out-of-range IDs.

- `sources` holds the committed revision of each reported file. The query must use `sourceId` 0. Other sources can be referenced in any order. Resolve each `sourceId` against this array, including IDs that occur only in omitted counts.
- `siteContexts` holds the distinct contexts of confirmed occurrences. Use an empty array if there are no sites. Assign consecutive `contextId` values in first-use order. Reject out-of-order first references to contexts. Visit producers, readers and existence checks in order. For a shape, visit each field in returned order and process its sites before descending into its children.
- An unresolved example has exactly `sourceId`, `range`, `expression`, `category`, and `kind`. Wire `reason` is forbidden; Serena derives the display explanation from `kind`. Its location is independent of the site contexts.

Each context has `sourceId`, `expression`, `enclosingScope`, `syntaxKind`, `conditional` and optional `viaHelper`. The conditional flag is a boolean. The expression, scope, syntax kind and helper are strings. Compare all six values, including the presence of the helper, when sharing contexts.

A shape site has exactly `contextId` and `range`. A usage site also requires `matchRole` and permits an optional string `originLabel`. The match role is one of `exact`, `ancestor_write`, `descendant_write`, `ancestor_access` and `descendant_access`. Return all confirmed usage sites. Each occurrence keeps its exact UTF-16 range. For example, the keys in `cfg = struct('x', 1, 'y', 2);` share one context but have distinct column ranges [14, 15) and [22, 23).

Serena resolves the references before rendering. Its Python sites retain their full ranges and shared immutable contexts. It counts each excluded occurrence separately, even when several sites share an excluded context.

#### Struct shape tree

The keys of `fields` and `children` are field names. Join successive keys with dots to form a path relative to the selection. For example, when the selection is `cfg.radio`, a field `channel` with child `gain` gives the path `channel.gain`. The query prefix is `radio`.

Each node uses sparse wire metadata. Omit `produced` when it is `never`, `consumed` when it is `never`, `hasExistenceCheck` when it is false, `status` when it is `complete`, and `children` for a leaf. Restore those defaults while decoding. The boolean `truncatedByDepth` remains optional and independent of the field limit. The requested site mode determines the remaining keys at every level. Reject extra keys in a shape response, query or node.

#### Struct shape limits

Count all returned nodes recursively, including parent nodes. Reject a tree with more than 1024 nodes or a depth greater than `maxDepth`. The server records `field_limit` only when it omits a field after returning 1024 nodes across the tree. This cause requires exactly 1024 returned nodes. Serena derives `truncated_by_field_limit` from the cause. A tree with exactly 1024 nodes and no omitted fields has complete field count coverage. The requested depth has its own flag, `truncatedByDepth`.

#### Struct shape sites

Serena requires `site_mode` on `get_struct_shape`. It sends exactly `target`, `maxDepth` and `siteMode` in one request. The server rejects a missing or invalid mode with `InvalidParams` before analysis. Serena decodes the response using the requested mode. The server does not echo the mode.

For each field, partition confirmed occurrences by role before project filtering. Each occurrence contributes either one sampled site or one count in `omittedBySource`.

| `siteMode` | Confirmed sites | Counts per source |
| --- | --- | --- |
| `sampled` | Require a top-level `siteContexts` table, including an empty table when there are no sites. Include each node's `producers`, `readers` and `existenceChecks` arrays only when nonempty. | Count each occurrence beyond the sample limit. |
| `counts` | Omit the top-level `siteContexts` table. Omit all three site arrays on every node. Skip ranking. | Count every occurrence. |

In `sampled` mode, rank unconditional sites first. Then order by URI, start line, start character and syntax kind. Keep the first three producers, three readers and two existence checks, or all available occurrences if fewer. The limits for `counts` mode are zero. The mode does not change unresolved examples, coverage, source verification or tree limits.

Group unsampled occurrences by canonical file in `omittedBySource`. Omit this property when there are no such occurrences. Otherwise return one row per contributing file in canonical URI order. Every row has `sourceId` and only the positive members among `producers`, `readers` and `existenceChecks`; omitted role counts decode as zero. Each row retains at least one positive count. In `sampled` mode, a positive count requires a full sample for that role. A source can supply both sites and omitted counts.

Suppose the selected file supplies three reads and a helper supplies a fourth. In `sampled` mode, the selected file supplies the three sampled reads. The field includes the following omission.

```json
{
  "omittedBySource": [
    {"sourceId": 1, "readers": 1}
  ]
}
```

In `counts` mode, the same field reports both sources.

```json
{
  "omittedBySource": [
    {"sourceId": 0, "readers": 3},
    {"sourceId": 1, "readers": 1}
  ]
}
```

Add the raw sample length and the unsampled counts for each role to obtain its total. Add excluded samples and excluded unsampled counts once to obtain `filtered_occurrence_count`. Verify each admitted revision once, including sources referenced only by counts. Only excluded locations that the server returned produce dropped-location diagnostics. These can include unresolved examples in either mode.

Excluded producers affect production coverage. Excluded readers and checks affect consumption coverage. Mark the affected nodes, their ancestors and overall coverage partial. In this example both modes report four reads. Excluding the helper makes consumption partial and adds one filtered occurrence.

Serena stores `site_mode` on the Python result. In `counts` mode, Python site lists are empty. In `sampled` mode, the result retains all admitted samples even if the answer limit hides them. A detailed sampled answer numbers admitted contexts in first-use order. `site_contexts` contains project-relative paths and the shared expression, scope, syntax kind, conditional flag and optional helper. Each displayed site has `context_id` and the zero-based start `line` and UTF-16 `character`. If no sites remain, return an empty table. Counts and reduced answers omit the table. Reducing the answer never triggers another request.

#### Source revisions for field results

Every analyzed response to `matlab/fieldPathUsagesWithStatus` and `matlab/structShapeWithStatus` must include a `sources` array. Use the open and closed record formats defined above. Each distinct canonical URI in the following locations must have exactly one source record.

- The query
- Each producer, reader and existence check
- Each reported site and each `omittedBySource` row at every level of the struct field tree
- Each unresolved candidate

A file that appears only in diagnostics or omitted unresolved examples has no record. The query source must match the revision in the request. Missing, extra or duplicate records and malformed evidence are protocol errors.

The server takes the revision, normalized text and parse data from the same committed index entry. It cannot fill gaps with live document text or a new disk read. It discards the evidence when an attempt fails. Only the successful attempt supplies the response. Incomplete workspace coverage must be explicit.

Serena checks the source table against all returned locations before it filters paths. It reads only admitted sources. For each admitted source, it verifies the revision and checks the UTF-16 ranges against that text. Endpoints beyond a line or within a surrogate pair are invalid. Local source drift during verification raises `StaleSymbolSourceError`. Serena extracts requested snippets from the verified text. A later file change cannot substitute a different line in the result.

### File-grouped navigation evidence

`matlab/definitionWithStatus`, `matlab/referencesWithStatus`, `matlab/resolveImplementations`, and `matlab/resolveOutgoingCalls` group all local navigation entities by committed file revision in `files`. None of these methods accepts or emits top-level `entities` or `sources`.

Each file group has `revision` (the open or closed source record described above) and `entities`. Reference groups also carry `sites` or the negotiated `runs` array. Local wire entities omit `uri`; their URI is the enclosing group's `revision.uri`. Entity IDs are unique across the entire response, including entities in other files. File groups are ordered by indexed URI, and entities keep registration order within each group. Field analysis, struct shape analysis, and mutation planning keep their own flat `sources` contracts.

Outside references, every emitted group contains at least one entity; empty outcomes use `files: []`. A diagnostic alone never creates a group. Serena validates all groups, revisions, and response-wide ID closure before applying project rules, then derives each public entity's URI from its admitted snapshot.

### `matlab/definitionWithStatus`

The `files` groups contain exactly the local declarations or local ambiguity candidates. Each entity is a symbol, binding, file or section. For a resolved definition, `declarationIds` lists all valid declarations in priority order, so the primary entity comes first even when its group is not first. A concrete `@Class/method.m` implementation takes precedence over its linked prototype. An ambiguous result uses `ambiguityCodes` and may have empty `candidates` and `files` when the conflict is known without candidate declarations. External, unsupported, and missing definitions return `files: []`.

### Coverage for references and implementations

Both methods return a closed object with `outcome`, `files`, `failedFiles`, `skippedFiles` and the method-specific fields below. The outcome determines one additional field.

| Outcome | Required field | Meaning |
| --- | --- | --- |
| `analyzed` | `limitations` | The server returned its verified findings and all diagnostic evidence. An empty array is valid. |
| `unsupported` | `reason` | A nonblank explanation of why the search is unavailable. No matches are returned. |

The server sends distinct limitation codes in lexical order. Serena treats them as a set. Each method accepts only the codes specified here. Neither method accepts top-level `status` or `coverageCauses`.

| Limitation | Applies to | Meaning |
| --- | --- | --- |
| `workspace_discovery` | Both | Workspace or class folder discovery was incomplete. |
| `release_unavailable` | Both | The MATLAB release is unknown or older than R2026a, so import precedence could not be verified. |
| `unverified_implementation` | Implementations | The server could not verify an implementation, its declaration or its eligibility to override a member. |

For each analyzed response, Serena combines the limitations with the following causes **before** it applies project rules. The server must return the full diagnostic arrays for these searches. Display limits apply only after admission.

| Cause | Evidence |
| --- | --- |
| `failed_files` | At least one entry in `failedFiles` |
| `skipped_files` | At least one entry in `skippedFiles` |
| `unresolved_candidates` | At least one entry in `unresolvedCandidates` |
| `unresolved_owners` | A confirmed reference site with an unresolved owner |
| `unresolved_superclasses` | At least one entry in `unresolvedSuperclasses` |
| `inheritance_cycles` | At least one entry in `cycles` |

Any cause or rejected match makes an analyzed result `partial`. All other analyzed results are `complete`. Unsupported results stay `unsupported`. Filtering cannot remove a cause. For example, if a skipped file is ignored and release information is unavailable, Serena retains both causes, counts one rejected diagnostic and reports the release limitation once.

Serena counts rejected matches in `dropped_locations` and rejected diagnostics in `dropped_diagnostics`. Each rejected diagnostic carries only its category and the reason for rejection. If a cycle includes a rejected file, Serena withholds the entire cycle because the names can identify the rejected class. The REPL and tools use one warning with the retained counts, rejection counts and independent limitations.

### `matlab/referencesWithStatus`

The client can send `experimental.matlabReferenceRuns: true` beside the exact `matlabAnalysisProtocol` version object. The server echoes the flag only if it accepts both capabilities. Use the compact format only when both peers send `true` during initialization. Otherwise use the default v56 format. The choice applies to every file in this response and to no other request method.

With `experimental.matlabReferenceDeltas: true` on both peers, a synchronized client can add
`referenceCursor` to a reference request with `readLease: true`. This requires compact runs and
read leases. Use zero for the first request. The server performs the live search each time and
keeps one comparison base per connection. Only complete workspace results with closed sources,
resolved owners, a lease, at most 512 files and at most 2,048 sites qualify.

* Without `referenceDelta`, process the ordinary response.
* With only `referenceDelta.cursor`, process all files and retain the complete admitted groups.
  An unknown cursor produces this form for an eligible result.
* With `referenceDelta.base`, match that cursor to the retained session and admission policy.
  Walk `referenceDelta.order` in result order. For each `-1`, consume the next fresh file.
  For each nonnegative integer, reuse the complete file group at that zero-based base index.
  The target always arrives fresh, including recursive sites. IDs remain unique within the
  reconstructed response. Retained groups have identical revisions, entity fields, roles,
  owners and spans. IDs may change between responses.
* Reuse the previous scanned names only when `referenceDelta.inputsUnchanged` is true.
  Otherwise use the new lease inputs. On a base mismatch, request the answer without a cursor.
  Remove the extension fields before normal decoding. Restore all groups before filtering.
  Keep only a newer cursor from a complete admitted response. Lease revocation prevents local
  replay and does not require repeating a completed search.

In compact mode each file has exactly `revision`, `entities` and `runs`. Each run has exactly `spans`, `role` and one of `ownerId` or `ownerIssue`. Group consecutive sites in file order. Start a new run when the role, owner ID or owner issue changes. Keep the distinction between an ID and an issue. Append four integers per site to the nonempty flat `spans` array in this order — start line, start character, end line, end character. Lines and UTF-16 character offsets are zero-based. The end is exclusive. For example, the following run encodes two calls to a six-character name.

```json
{"role":"identifier","ownerId":"e1","spans":[1,8,1,14,2,8,2,14]}
```

Use `runs: []` for an empty site list. Apply all site rules below to the expanded sequence. Preserve each file revision and check each owner link within that file.

In the default format each site has exactly `span`, `role`, and one owner field. `span` is the UTF-16 occurrence range. A resolved physical owner uses `ownerId` with a response-wide entity ID; an unresolved owner uses a closed `ownerIssue` code (`source_unavailable`, `parse_error`, `out_of_bounds`, `ambiguous_callable`, `ambiguous_section`, `ambiguous_class`, `boundary_straddle`). Legacy `ownerReason`, `range`, and nested `owner` representations are invalid. Serena derives the display explanation from `ownerIssue`. Owner attribution and site ordering are unchanged.

If a position selects no symbol, for example in a comment or in whitespace, return `RequestFailed` with `data.reason` set to `target_not_found`. Recheck the bound source first. A change to that source takes precedence and returns `ContentModified`. A verified named selection such as a script section remains valid even if its heading has no selectable token. A verified target with no references can have complete coverage.

The response also requires `files` and `unresolvedCandidates`. The target and scope depend on the outcome.

| Outcome | Target and scope | Findings |
| --- | --- | --- |
| `analyzed` | Require `targetEntityId` and `symbolScope`. | Return all verified sites, including those with unresolved owners. |
| `unsupported` with a verified target | Require `targetEntityId`. Include `symbolScope` only if known. | Return only the target entity and its file with empty `sites` or `runs`. |
| `unsupported` without a verified target | Omit `targetEntityId` and `symbolScope`. | Return empty `files`. |

#### Unresolved reference candidates

`matlab/referencesWithStatus` and `matlab/planMutation` refusals use the same unresolved-candidate record. Every record has exactly four keys: `uri`, `range`, `expression` and `causeCode`. `uri` is a canonical absolute file URI, `range` uses UTF-16 coordinates, and `expression` is nonblank. The server keeps detailed internal analysis reasons off the wire. Serena validates every record before project filtering and derives `NavigationUnresolvedCandidate.reason` from this closed table for all three operations.

| `causeCode` | Serena explanation |
| --- | --- |
| `conditional_import` | A conditional or loop-scoped import prevents verification. |
| `dynamic_dispatch` | MATLAB could not verify a dynamic call. |
| `inheritance` | MATLAB could not verify an inherited reference. |
| `unverified_reference` | MATLAB could not verify the reference. |
| `ambiguous_reference` | The reference is ambiguous. |
| `script_argument_uncertain` | An earlier script may have changed the value passed to 'run'. |
| `script_target_unresolved` | MATLAB could not verify the script target. |
| `script_effects_unverified` | MATLAB resolved the script but could not verify its effects. |
| `script_variable_conflict` | The script defines a variable that conflicts with the selected name. |
| `caller_variable_conflict` | A caller variable can change how the script resolves the selected name. |
| `script_scope_uncertain` | The script may affect references to the selected symbol in this scope. |

Candidate order, repeated findings and empty arrays are preserved. An excluded candidate still causes partial coverage and contributes one path-free dropped diagnostic. No endpoint accepts a candidate-level `reason`, `message`, legacy `cause`, or any other extra field.

In the default format each file has exactly `revision`, `entities` and `sites`. `revision` is the open or closed source record described above. `entities` holds the target or resolved owners in that file. The site array contains references in that revision. Include one group per canonical file, ordered by indexed URI. Include the target entity's file even when declaration filtering removes all sites. Each other group must contain at least one site and may have empty `entities` when all of its sites have unresolved owners. Files mentioned only in diagnostics do not get a group.

A default or expanded site has exactly `span`, `role`, and either `ownerId` or `ownerIssue`. It inherits its URI from `revision`. `span` uses UTF-16 coordinates. `role` is one of `declaration`, `identifier`, `import`, `metaclass`, `string_dispatch` or `run_script`. Each confirmed physical `(canonical file, span)` occurrence is classified once per attempt: target declaration ranges take `declaration`, verified physical constructs (`import`, `metaclass`, `string_dispatch`, `run_script`) take precedence over generic `identifier` evidence regardless of discovery order, and ranges are unique within each file group. `includeDeclaration` and `includeImports` filter finalized roles before caller files are pinned or owners resolved; standard LSP references, rename and safe delete project from the same per-attempt collection. Order sites by start position, end position and `role`.

- A resolved owner uses `ownerId`. The entity must be in the same file group's `entities`. The groups contain exactly the target and resolved owners, with one record per ID.
- An unresolved owner uses `ownerIssue` (one of `source_unavailable`, `parse_error`, `out_of_bounds`, `ambiguous_callable`, `ambiguous_section`, `ambiguous_class`, `boundary_straddle`). Keep the site. Serena derives partial coverage and the display explanation from `ownerIssue`.

Serena shares one immutable `ReferenceCoverage` value across the location, symbol and filtered results. In Python, `result.coverage.unresolved_owners` holds confirmed occurrences with their source snapshots and owner explanations. These sites remain in location results. Only sites with resolved owners can produce referencing symbols. The separate `result.coverage.unresolved_candidates` tuple holds possible matches. The two categories share one display limit, with possible matches first and separate totals and omission counts. When a diagnostic check requires complete references, a partial lookup stops the check and reports the same coverage details.

For owner attribution, prepare one physical symbol tree per file with retained sites in each attempt. Resolve each range independently. Sites with the same physical owner share one entity ID. Prefer the deepest enclosing callable. For script code, use the enclosing explicit section when present. For class-level code, use the enclosing class. Use the file only for proven top-level code. Discard prepared trees before retrying.

Serena checks all revisions and owner links before workspace filtering. A rejected target stops the request. Dropped sites retain individual diagnostic entries. Kind filters affect confirmed references only. When preparing snippets, Serena verifies each retained snapshot once per request. It extracts all windows for that snapshot from the same verified text and returns them in reference order. A change before verification raises `StaleSymbolSourceError`. A later change cannot replace text in the result. Each new request verifies its snapshots again.

For diagnostics with reference checking, Serena selects the target and distinct admitted owners before any pull. It retrieves one full standard `textDocument/diagnostic` report per language-server instance and admitted source revision, verifies that revision before and after the pull, and applies the ordinary owner-line and severity filters independently. The target remains first and owners retain first-use order. A diagnostic can appear under overlapping file and section owners. Reports are local to one operation: retries and later operations retrieve current reports again. Incomplete reference coverage stops the operation before any diagnostic pull. Case 285 pairs named and position selection with two function owners, a script file and its section, and a changed report in a later operation.

### `matlab/resolveImplementations`

Implementation lookup requires workspace indexing. Standard `textDocument/implementation` is independent of this method.

The response also requires `implementationIds`, `files`, `unresolvedSuperclasses` and `cycles`. A verified `target` is either `{ "kind": "entity", "entityId": string }` or `{ "kind": "external", "externalTarget": ExternalTarget }`. Omit the key when the target is unavailable. An explicit null is invalid.

| Outcome | Target | Findings |
| --- | --- | --- |
| `analyzed` | Verified | Return the target and all verified implementation IDs in `files`. An external target can have local implementations. |
| `analyzed` | Unresolved external superclass | Require at least one `unresolvedSuperclasses` diagnostic. Return empty `implementationIds` and `files`. |
| `unsupported` | Verified | Return empty `implementationIds`. Include only the local target entity in `files`. External targets require `files: []`. |
| `unsupported` | Unavailable | Return empty `implementationIds` and `files`. |

- **Target provenance & closure invariants:**
  - Local vs. external target provenance is decided by configured workspace folder containment (`WorkspaceIndexer.getWorkspaceFolderUris()`) and metadata provenance. Any target inside configured workspace folders (even if ignored or excluded from `eligibleFileKeys`) retains `target.kind === "entity"` so the client admission gate refuses ignored/disallowed local targets with `ValueError`. Targets outside all configured workspace folders (e.g., external superclasses or on-path external files) emit `target.kind === "external"` while preserving admitted local workspace implementations.
  - Every `implementationIds[i]` is unique, exists in a file group's `entities`, and has `entityKind === "symbol"` (unmatched or ambiguous sites are omitted and mark coverage `partial`; variable `binding` entities are never synthesized).
  - Local `target` (`target.kind === "entity"`) has `entityKind === "symbol"` for `analyzed`, and `entityKind` in `{"symbol", "section", "file"}` for target-verified `unsupported`.
  - Emitted entities match referenced IDs (`implementationIds` ∪ `{target.entityId}`) 1-to-1, and every emitted file group has at least one referenced entity.
  - `unresolvedSuperclasses[i]` has exact keys `["subclassUri", "subclassName", "superclassName", "cause"]`, where `cause` is one of `"failed_file" | "not_found" | "metadata_error" | "metadata_unavailable"` (wire `reason` is forbidden; Serena derives the display explanation from `cause`); `cycles[i]` has exact keys `["classes", "uris"]` (`uris.length` may be `< classes.length` when a cycle includes external classes).

### `matlab/resolveOutgoingCalls`

Outgoing calls work with either workspace indexing setting. The server checks the working directory when it resolves a relative subfolder for `run`. A separate implementation file for a selected `@Class` prototype is a dependency. The submitted source identifies the prototype.

The response has one of two closed forms.

- `outcome: "analyzed"` requires `callerId`, `callerKind`, `callees`, `issues`, `sites`, and `files`. It permits an optional `prototypeId`. Resolved sites have exactly `range`, `expression` and `edges`; unresolved sites have exactly `range`, `expression` and `issueId`. The presence of `edges` or `issueId` distinguishes the forms; the v51 `kind` tag and inline issue fields are rejected. Ambiguous issue rows have exactly `issue`, `ambiguityCodes` and `candidates`; every other issue row has exactly `issue`, `reason` and `candidates`.
- `outcome: "unsupported"` has only `outcome` and a nonempty `reason`.

`callerId` identifies the physical executable symbol or proven script file. Include `prototypeId` only for a distinct, linked `@Class` method prototype. All site ranges use the physical caller's zero-based UTF-16 coordinates.

`callees` stores each resolved target once per response in first-use order across sorted sites and their retained edges. A local callee has exact keys `kind: "entity"`, `entityId` and `targetKind` (`"unknown"` is forbidden; a file entity requires `"script"`). An external callee has exact keys `kind: "external"` and `externalTarget`. Callee identities are unique: local by `entityId`, external by `(origin, qualifiedName, kind, canonicalFileKey(uri) | null)`.

Each resolved site has at least one edge `{ calleeId, edgeKind, isVirtualDispatch }`, where `calleeId` is a zero-based index into `callees`. Every `callees` row is referenced by at least one edge; an analyzed result with no resolved edges has `callees: []`. Unresolved sites and candidates never create callee rows. Order sites by range start, range end and expression. Keep the first occurrence of identical `(calleeId, edgeKind, isVirtualDispatch)` edges at one site. Preserve distinct edge kinds, callees and virtual flags. A resolved branch cannot erase a failed proof.

`issues` stores each distinct unresolved explanation and its ordered candidates once per response. `issueId` is a zero-based index into this table. Number rows in first-use order across the sorted sites, require every row to have a referring site, and emit `issues: []` when there are no unresolved sites. Rows share only when the issue, normalized codes or exact reason, and complete ordered candidate records match. Candidate labels, local entity IDs and every emitted external-target field, including an exact file URI, participate in identity; object key order does not. Preserve candidate order. Ambiguity remains valid with zero candidates.

The following `callees`, `issues` and `sites` tables show two occurrences of one ambiguity, one resolved call and one candidate-free missing call. Their site order determines both ID sequences.

```json
{
  "callees": [
    { "kind": "entity", "entityId": "e_plain", "targetKind": "function" }
  ],
  "issues": [
    {
      "issue": "ambiguous",
      "ambiguityCodes": ["wildcard_import"],
      "candidates": [
        { "kind": "local", "label": "pkgA.helper", "entityId": "e_pkg_a_helper" },
        { "kind": "local", "label": "pkgB.helper", "entityId": "e_pkg_b_helper" }
      ]
    },
    { "issue": "not_found", "reason": "Could not resolve MetaOnly.", "candidates": [] }
  ],
  "sites": [
    { "range": { "start": { "line": 3, "character": 8 }, "end": { "line": 3, "character": 14 } }, "expression": "helper", "issueId": 0 },
    { "range": { "start": { "line": 4, "character": 8 }, "end": { "line": 4, "character": 13 } }, "expression": "plain", "edges": [{ "calleeId": 0, "edgeKind": "direct_call", "isVirtualDispatch": false }] },
    { "range": { "start": { "line": 5, "character": 8 }, "end": { "line": 5, "character": 16 } }, "expression": "MetaOnly", "issueId": 1 },
    { "range": { "start": { "line": 6, "character": 8 }, "end": { "line": 6, "character": 14 } }, "expression": "helper", "issueId": 0 }
  ]
}
```

A fully resolved response has `issues: []` and only `edges` sites. A candidate-free import ambiguity instead uses `{ "issue": "ambiguous", "ambiguityCodes": ["import_scope"], "candidates": [] }` in `issues`, with one or more `issueId` sites.

The `files` groups contain exactly the physical caller, optional linked prototype, local callees, and local candidates in issue rows, with one group per distinct local entity URI.

Serena derives completeness after it applies project rules. If a site loses its last edge, its issue becomes `filtered_target`. If an edge remains, the site stays resolved. Any unresolved site or rejected edge or candidate makes the result `partial`. All other analyzed results are `complete`. Hiding external callees for display does not change completeness.

When several wildcard imports match a call, use qualified names as candidate labels. Keep the list of matches in the candidate records only. This lets Serena omit an ignored match without exposing its path in the reason.

Serena emits one warning for a partial or unsupported result. It counts unresolved sites separately from rejected edges and candidates. Full per-site output retains complete ranges. Every reduced resolved or unresolved site retains its zero-based start line and UTF-16 character, while count-only summaries stay compact. The entire answer, including the warning, must fit `max_answer_chars`. A warning requires at least eight characters. For small budgets, prioritize the status and counts. Shortening the answer does not trigger another request.

### `matlab/planMutation`

| Operation | Exact request keys | Target rules |
| --- | --- | --- |
| `rename` | `operation`, `target`, `newName` | A non-blank string specifies the new name. Reference analysis includes declarations. |
| `safeDelete` | `operation`, `target` | Reference analysis excludes declarations from the set of blocking references. |

The resolved declarations must match the selected symbol in the specified physical file. Each attempt binds one selection, prepares the workspace and MATLAB release information, and analyzes references for the requested operation. Retain confirmed evidence even if other candidates remain unresolved. A refusal does not require another reference search.

The response has one of two closed forms.

| Outcome | Fields |
| --- | --- |
| `planned` | Require `outcome`, `workspaceEdit` and `planToken`. Permit an optional string `summary` and, for a rename, a nonempty `unresolvedCandidates` array. |
| `refused` | Require `outcome`, `code`, `reasonCode`, `scan`, `failedFiles`, `skippedFiles`, `unresolvedCandidates`, `blockingSites`, and (rename only) `collisions`. |

Only a planned response authorizes an edit. The edit contains only a nonempty `documentChanges` array. The token contains exactly `planId`, `editDigest` and `resources`. The server collects this evidence without registering the draft. After the final cancellation, source, dependency and revocation checks, the server publishes the plan synchronously. Only a successful publication may evict an older plan to make room. Standard LSP rename uses an unregistered edit.

#### Places to check after a rename

An incomplete reference scan does not prevent renaming a class or a function which is visible outside its file, if nothing indicates that the unresolved candidates involve the symbol. All of these conditions must hold:

- The scan is incomplete only because of unresolved candidates. A file which failed to index or was skipped still causes a refusal.
- The files of the candidates never mention the symbol's name, not even in a comment.
- The workspace contains no second definition with the same qualified name, which a changed search path could select.
- For a function, if a candidate is a dynamic call, no string in the workspace consists of the qualified name or contains a call of it.
- For a class, no string in the workspace consists of the qualified name, contains a call of it, or continues it with a member or a test, such as `pkg.Class.create` or `TestClass/testSize`. This applies without a dynamic call too, because functions such as `isa` take the name as text. A file name such as `TestClass.m` is allowed.

The response then lists the candidates in `unresolvedCandidates`, using the [unresolved reference candidate](#unresolved-reference-candidates) record. For a class, or if a candidate is a dynamic call, the array also contains each remaining string which includes the symbol's name, with `causeCode: "unverified_reference"`. The edit leaves all of these places unchanged. Their positions refer to the source before the edit.

In all other cases an incomplete scan causes a `partial` refusal with `references_incomplete`. This includes local functions and class members, as well as every safe delete. Standard LSP rename always refuses after an incomplete scan, because its response cannot name the places.

After a complete scan, renaming a class lists each string which includes its name in the same way, even if it consists of the qualified name. For every other symbol the array is absent.

#### Resource inventory ownership

The server is the sole owner of the planned filesystem inventory. Its mutation planner records every bound resource exactly once while preparing the plan — in the v35 resource inventory, not in parallel touched-file and touched-directory lists — and its freshness manager re-verifies that inventory before sealing. Rename and safe delete share one directory-traversal rule set that seals and re-verifies `@Class` folder trees and renamed directory trees. Serena owns project policy and transactional execution; it never re-discovers the planned tree.

- `resources` contains exactly `files` and `directories`.
- `files` maps every existing touched file URI to its exact raw-byte SHA-256. This includes original files from text edits, deletes and rename sources, as well as every regular file inside a renamed directory.
- `directories` lists every original directory the edit touches, including empty subdirectories, as distinct canonical file URIs in canonical order. It contains a class folder tree root and its empty subdirectories for a safe delete, and a renamed directory root plus all of its subdirectories for a class rename. The original URI spelling is preserved, which matters for Windows case-only renames where the destination aliases the source. The array is present on every successful plan and may be empty.
- The server fails closed during preparation if the edit references a directory that the planner did not inventory.

#### Workspace-root protection

Both rename and safe delete validate every source resource against the configured workspace roots once per layout attempt, independently of root order. Ordinary file edits and moves inside a root remain eligible. The server refuses to move or delete a directory `D` when any resolved root `R` satisfies `isPathWithinFolder(R, D)` — that is, when `D` is itself a configured root or contains a nested root (for example, renaming `@Solo` when `@Solo/private` is a workspace root). Standard LSP rename shares this check and rejects the request with `InvalidRequest`.

#### Refusal decision and reference scan

The server decides whether the operation can proceed. The `code` is `unsupported` for an unavailable operation, `partial` for an incomplete check or `rejected` for a confirmed conflict or invalid name. The `reasonCode` identifies the cause. Use exactly the [MutationReasonCode](../src/refactoring/MutationAnalysis.ts) values, including [ContractReasonCode](../src/refactoring/MatlabContractGuards.ts).

When a directory move or deletion would move or delete a configured workspace root after an otherwise eligible layout and complete reference scan, the server returns `code: "unsupported"`, `reasonCode: "workspace_root_conflict"` and `scan: "complete"`, with empty `failedFiles`, `skippedFiles`, `unresolvedCandidates`, `blockingSites`, and `collisions` (rename). Serena renders this refusal as "The operation would move or delete a workspace root." without exposing filesystem paths. Keep `unsupported_layout` for unrelated layout refusals; there is no alias or translation between the two codes.

The `scan` field describes reference analysis independently of the decision.

| Scan | Meaning | Example |
| --- | --- | --- |
| `not_run` | Preparation or selection stopped before the server could scan references. The conflict and candidate arrays are empty. File diagnostics can still be present. | A skipped file prevents a complete workspace index. The server returns `partial` with `workspace_incomplete`. |
| `partial` | Reference analysis was incomplete. Retain confirmed blocking sites, collisions, and unresolved candidates together. | A conditional import leaves possible callers unresolved. Safe delete still reports confirmed direct and literal calls. For a variable it returns `unsupported` with `variable_delete` even if some uses remain unresolved. |
| `complete` | The reference scan finished. Other checks can still prevent the operation. | Blocking references cause `rejected`. A later plan verification failure causes `partial` with `plan_unverified`. |

#### Apps and live scripts

For a function, class or static method that is visible outside its file, the server also scans the code of the App Designer apps (`.mlapp`) and live scripts (`.mlx`) in the workspace folders. It reads the files from disk for each request, applies the workspace ignore rules and never edits them.

- A use is a blocking site for both operations. Its `range` refers to the code which MATLAB extracts from the file, without the formatted text of a live script.
- A file whose code cannot be read or parsed is listed in `failedFiles`, and one which exceeds the analysis size limit in `skippedFiles`. The scan is then `partial`.
- Names which are assembled at runtime are not detected.

`matlab/referencesWithStatus` does not include these files.

#### Refusal evidence

Return all applicable arrays, even when empty. Each record has only the fields specified below. The server keeps raw discovery errors, MATLAB path probe output and internal explanations out of the response. Serena rejects unknown codes, extra fields and free-text `reason` or `message` fields.

| Array | Required for | Contents |
| --- | --- | --- |
| `failedFiles`, `skippedFiles` | Both operations | Absolute file URIs for files that failed to index or exceeded the analysis size limit, respectively. |
| `unresolvedCandidates` | Both operations | The same [unresolved reference candidate](#unresolved-reference-candidates) records and cause-derived explanations used by `referencesWithStatus`. |
| `blockingSites` | Both operations | Each confirmed non-declaration reference preventing an edit has `uri`, `range`, and `role` (`identifier`, `import`, `metaclass`, `string_dispatch` or `run_script`). Require `expression` from the confirmed occurrence for `string_dispatch` and `run_script`, and omit it for the other roles. Exclude declarations and self-references inside property accessors removed with the property. |
| `collisions` | Rename only | A discriminated union over source bindings, name, layout, precedence, and filesystem conflicts (literal and script references are `blockingSites`). Variable, explicit-import, function declaration, and class-member conflicts use exact keys `{kind: "binding_conflict", bindingKind, uri, range}` where `bindingKind` is `"variable"`, `"explicit_import"`, `"primary_function"`, `"local_function"`, `"nested_function"`, `"class_name"`, `"method"`, `"property"`, `"event"`, or `"enumeration_member"` and `range` is the required defining identifier range (no `message` or `relatedUri`). For `variable`, `range` is the owner's parameter, persistent/global declaration, or earliest defining assignment (using the first component of dotted assignments); nested scopes without an explicit declaration share the enclosing binding. For `explicit_import`, `uri` and `range` identify the winning effective exact import's last component at its original URI, or the pre-existing direct import's last component when a renamed direct import would claim the same alias in that scope. For class and class-member renames, `class_name` points to the owning `classdef` identifier (an explicit constructor shares this name and is not reported twice), `method` points to the concrete implementation's name identifier (the external `@Class/method.m` definition when prototyped, or the prototype identifier for abstract/prototype-only methods), `property` points to the property identifier (falling back to the `get.` then `set.` suffix for accessor-only declarations), `event` points to the `events` block identifier, and `enumeration_member` points to the `enumeration` block identifier. Each physical binding is reported at most once per rename attempt; direct import clashes are emitted first per file, followed by variable and nested-function bindings in scope order, while bare-call `shadows_bare_reference`, `step1_variable_capture`, `step2_exact_import_capture`, and `step2_import_hijack` findings remain per occurrence. A disputed alias stops Step 1/Step 2 lookup for dependent sites without falling through to lower-precedence steps. Caller-site captures and reference shadows use `{kind: "site_conflict", uri, range, cause}` with optional `relatedUri`, where `range` is required and belongs to `uri`, and `cause` is one of [RenameSiteConflictCause](../src/refactoring/MatlabRenameValidator.ts) (`shadows_bare_reference` or the 13 `step…` codes). Each physical `(uri, range)` carries at most one winning `site_conflict` per attempt: per-scope Step 1/Step 2 decisions and unedited-reference ranges are shared across edited callers and reverse-wildcard files, so an effective exact import outranks a wildcard import in either statement order and reports `step2_import_hijack` once per affected call without rescanning a mixed-import scope. Independent scopes in the same file retain their own findings and the existing emission order. Destination shadowing uses `{kind: "destination_conflict", uri, cause}` with optional `relatedUri` and no `range`, where `cause` is one of [RenameDestinationConflictCause](../src/refactoring/MatlabRenameValidator.ts) (`builtin_shadowing`, `simulink_model_shadowing`, `namespace_or_path_shadowing`, `namespace_precedence_shadowing`, `path_shadowing`). Each distinct `(cause, canonical uri, canonical relatedUri)` is emitted once per attempt even when both default and package-root lookup contexts match; distinct related paths and distinct causes remain separate records. Generic top-level collision kinds (`builtin_shadowing`, `simulink_model_shadowing`, `namespace_or_path_shadowing`, `namespace_precedence_shadowing`, `path_shadowing`, `pre_r2026a_class_precedence`, `shadows_bare_reference`, and the `step…` kinds) as well as `local_scope_collision`, `import_collision`, `function_conflict`, `functionKind`, `step2_exact_import_conflict`, `step2_exact_import_variable_conflict`, `step2_exact_import_nested_fn_conflict`, `class_member_collision`, `constructor_name_collision`, and `accessor_collision` are retired. Filesystem destination and sibling-shadowing findings are grouped into one `resource_conflict` record per canonical path: exact keys `{kind: "resource_conflict", uri, causes}` where `causes` is `["destination_exists"]`, `["filesystem_shadowing"]`, or `["destination_exists", "filesystem_shadowing"]` (no `message`, `range`, or `relatedUri`). Standalone `destination_exists` and `filesystem_shadowing` kinds are retired. |

For an inline method or strictly private inline property rename in an `@Class` folder with no file move, when no indexed class declaration owns the proposed name, the server inspects exactly `<@Class>/<newName>.m` on disk. If that file exists (even when excluded from indexing), validation refuses with one `resource_conflict` carrying `causes: ["filesystem_shadowing"]` at that URI; Serena withholds the excluded path and reports one hidden collision. If it is absent, the server seals that path as an expected-absent requirement on the plan (kept out of the workspace edit, resource inventory and plan token). Creating `<@Class>/<newName>.m` before sealing then fails `matlab/validatePlanFreshness` with `reasonCode: "rename_destination_changed"` and that URI (counted as hidden by Serena when excluded), whereas an unexcluded new `.m` file is caught earlier by the workspace file-set check (`file_set_changed`). Renames to an unused name still plan and seal.

Resource conflicts keep move order across the validation attempt (inner classdef file move before enclosing `@Class` folder move). Within a move, an occupied destination is placed first, followed by remaining sibling matches sorted by canonical path key in UTF-16 code units; directory-entry spelling is preferred when destination and sibling checks match, and later causes merge into the first position. Only the current validation stage runs; later precedence probes are not evaluated to collect more examples.

Serena validates the evidence and counts each category before applying project rules. Check every site URI and collision URI before filtering. Binding conflicts, resource conflicts, and destination conflicts without `relatedUri` carry one path; site conflicts and destination conflicts with `relatedUri` also check `relatedUri`. If either location is excluded, withhold the whole record and count it once in its own category (`dropped_sites` or `dropped_collisions`). For excluded evidence, retain only its category and the reason for exclusion. Never build the heading or details from excluded records.

Serena renders the explanation from the codes and admitted evidence. Each category total includes admitted and hidden records. Apply display limits after admission: safe delete shows every admitted blocking site, while rename shows up to five admitted blocking sites (each with `[role]`, zero-based start line and UTF-16 column, and optional expression), up to five collisions (each ranged collision rendered at zero-based start line and UTF-16 column, with the coordinate heading shown when any displayed collision has a range), and one unresolved candidate as examples. If the only blocker is hidden, the refusal still stands. Filtering never authorizes an edit or triggers another search.

Selection failures, cancellation and stale sources use their existing JSON-RPC errors.

### Project rules for planned edits

The server must retain every reference required for a correct rename or safe delete, including those in additional workspace folders. Serena decides which paths the project permits it to modify. An excluded reference can block a deletion even when Serena withholds its location.

Serena copies the plan and checks all affected paths before reserving them or requesting a seal. Serena decodes the ordered edit exactly once into an immutable execution plan; admission and execution consume that decoded plan instead of re-interpreting the wire edit. The check covers the paths named by the token inventory (`resources.files` and `resources.directories`) and every rename destination, projected through the ordered edits. Apply renames in order. For an inner class file rename followed by its folder rename, check both the intermediate and final names. Apply the containing workspace folder's project rules even when a destination does not exist yet. An unignored file can move with a folder regardless of its extension. Serena rejects an edit that references a path outside the token inventory. Admission performs no filesystem traversal; the live transactional preflight and freshness checks remain.

Serena also compares every original `resources.directories` entry against its configured workspace roots (including a local project root that was not advertised to the server). If any original touched directory equals a configured root, Serena refuses the entire edit before reservation. Because `resources.directories` inventories every subdirectory moved with a renamed folder, an exact match also catches implicit moves of nested roots that the server could not see.

If any required path is excluded, reject the entire plan. Report the number of hidden paths without their names. Leave the files unchanged. Never remove an operation or rewrite the plan to fit project rules.

### Plan validation and synchronization

Serena computes `editDigest` from the same copy it will apply. The digest is the lowercase SHA-256 of the UTF-8 JSON representation of `workspaceEdit`. Sort object keys recursively, preserve array order, and omit whitespace between tokens. Encode Unicode characters directly except where JSON requires escaping. A digest mismatch stops the transaction before the validation request.

Before writing, Serena reserves the affected paths and rejects conflicts with open buffers. It sends `matlab/validatePlanFreshness` with exactly `planId` and `editDigest`. The server checks that the plan remains active after the disk scan. Serena verifies the resource inventory file hashes before writing. It sends `matlab/syncAfterWorkspaceMutation` with exactly `changedUris`, an array of file URIs for the final state after commit or rollback.

Each response contains exactly the keys listed for its outcome.

| Method | Outcome | Keys in addition to `outcome` |
| --- | --- | --- |
| `matlab/validatePlanFreshness` | `fresh` | `sealedPlanId` must equal the submitted plan ID. |
| `matlab/validatePlanFreshness` | `stale` | `reasonCode` from [StalePlanReasonCode](../src/refactoring/MutationPlanManager.ts) and `affectedUris`. |
| `matlab/syncAfterWorkspaceMutation` | `synced` | `workspaceEpoch` and `pathEpoch`, both integers. |
| `matlab/syncAfterWorkspaceMutation` | `failed` | `reasonCode` from [SyncFailureReasonCode](../src/refactoring/MutationPlanManager.ts) and `affectedUris`. |

The server sends distinct canonical file URIs in lexical order in `affectedUris`. An empty array is valid for a failure without a specific file. The server keeps raw error text and filesystem paths out of the explanation. Serena validates all identities, then applies project rules before formatting a message. Show admitted paths and the count of excluded files. Retain only admitted URIs for retry, even when all are excluded.

A stale result stops the transaction before any write. A synchronization failure after commit reports that the files changed on disk. It does not trigger a second edit or a rollback.

## Paired Release Verification

Run `scripts/verify_matlab_contract.py --server-repo <path-to-MATLAB-language-server>` from Serena. Use `--receipt <path>` for a JSON receipt. Both checkouts must be clean and committed. The gate checks that the `protocolVersion` header matches Serena in `tests/fixtures/matlab-source-revision.json`, `tests/fixtures/matlab-navigation.json` and `tests/fixtures/matlab-field-analysis.json`. It builds `out/index.js` with `npm run package`, builds the three focused CommonJS stdio test harnesses once into a disposable scratch directory with `node build/buildPairedHarnesses.cjs`, and runs the manifest with parallel pytest workers (`--workers`, default `min(6, CPU count)`, `--dist=worksteal`; pass `--workers 1` for serial execution or `--harness-mode source` for per-process TypeScript loading). It verifies both commit IDs, both lockfiles and the bundle digest before and after the tests.

The gate requires every case in Serena's `test/solidlsp/matlab/paired_cases.txt` to pass exactly once with zero skips. Each struct shape scenario runs in both `sampled` and `counts` modes. Case numbers below are manifest line numbers. Append new cases to preserve those references.

| Cases | Checks |
| ---: | --- |
| 1-6 | Built bundle handshake, catalog integration including a `..data` directory, and attempt limits for symbol, field and shape queries |
| 7-14 | Declaration, references, bound navigation, implementations and outgoing calls |
| 15-26 | External targets with indexing enabled and disabled, rename and safe delete |
| 27-35 | Source identity, symbol body revisions, target replacement and document lifecycle |
| 36-40 | Result revisions, verified snippets and grouped references |
| 41-56 | Field and shape coverage at 39, 40, 41 and 80 unresolved candidates and shape limits at 1024 and 1025 fields |
| 57-68 | Wide constructors, distinct assignments, nested selection, excluded helpers and mode-specific response keys |
| 69-96 | Readers and existence checks from admitted and excluded helpers within and beyond sample limits |
| 97-102 | Producers, ancestor coverage and changed sources referenced only by counts |
| 103-114 | Known and unresolved helper reads with incomplete workspace discovery or unavailable release information |
| 115-118 | One read from `..data/makeConfig.m` in an untrusted workspace, admitted or explicitly ignored in each site mode |
| 119-122 | References and implementations with unavailable release information and a rejected match or skipped-file diagnostic |
| 123-126 | Outgoing calls with and without a missing call, an admitted or ignored helper in a second workspace, and a 60-character answer limit |
| 127-128 | Ambiguous wildcard imports with both candidates admitted or one ignored in a second workspace |
| 129-132 | Rename and safe-delete refusals with direct and literal calls, with and without a conditional import |
| 133-136 | Symbol search with excluded failures, excluded skips, mixed diagnostics and discovery alone. Each case retains a verified match. |
| 137-148 | Rename and safe delete with an admitted caller, mixed visibility, only a hidden blocker, an ignored conditional import, a skipped file or five hidden conflicts before an admitted example |
| 149-155 | Admitted and excluded direct callers, an excluded rename destination, and admitted or excluded files during freshness and post-commit synchronization checks |
| 156-159 | Nested class-folder deletion with empty subdirectories, an ignored empty directory in a renamed class folder, intermediate rename destinations of a class rename, and directory changes detected after planning |
| 160-163 | Rename and safe delete of `@Solo` when `P` and `P/@Solo` are workspace roots, in both root orders |
| 164-167 | Rename and safe delete of `@Solo` when `P` and `P/@Solo/private` are workspace roots, in both root orders |
| 168 | Rename of `@Solo` when `P` and sibling `P/@Solo2` are workspace roots, returning the inner file rename before the outer folder rename |
| 169 | Rename exposing the single `resources` inventory, the decoded immutable execution plan, and a committed transaction over both |
| 170 | Safe delete of `@Solo` exposing the single `resources` inventory with its class folder tree, and a committed deletion over both |
| 171 | Rejection of a legacy v34-shaped token (`touchedFileHashes`/`touchedDirectoryUris`) and of edits decoded outside the plan inventory |
| 172 | Decode-once execution: the immutable operations survive wire-edit tampering, while the digest still binds the submitted edit |
| 173 | Conflicting exact imports produce `import_scope` with zero candidates in definition and outgoing calls |
| 174 | Visible receiver alternatives preserve both qualified candidates and zero drops |
| 175 | Mixed receiver visibility retains one candidate and reports one hidden candidate per lookup/site |
| 176 | Fully hidden receiver alternatives retain ambiguity and report two hidden candidates per lookup/site |
| 177 | Resolved script variable conflict preserves `script_variable_conflict` and its exact editor explanation across reference search, rename, and safe delete |
| 178 | Caller variable conflict preserves `caller_variable_conflict` across all three operations |
| 179 | Unresolved script target preserves `script_target_unresolved` and one delete blocker |
| 180 | Unverified script effects preserve `script_effects_unverified` and one delete blocker |
| 181 | Script-mutated `run` argument preserves `script_argument_uncertain` and one delete blocker |
| 182 | Script executing in local helper scope preserves `script_scope_uncertain` |
| 183 | Ignored script caller preserves partial coverage and `script_variable_conflict` on the wire while showing only the hidden count |
| 184 | Unrelated script variable produces complete coverage, a rename plan, and a safe-delete blocker without candidates |
| 185 | Mixed identifier and literal dispatch blocks rename for the literal alone and safe delete for both roles |
| 186 | Two literal dispatches on one line remain two distinct `string_dispatch` blocking sites with separate columns |
| 187 | Ignored literal and identifier blockers still refuse both operations with hidden site counts |
| 188 | Partial scan keeps confirmed blockers separate from `dynamic_dispatch` candidates |
| 189 | Direct identifier reference allows rename planning while blocking safe delete |
| 190 | Name collision reaches validator checks only when no literal or script blocker exists |
| 191 | Isolated recursive/import fixture plans rename and blocks safe delete for identifier and import sites |
| 192 | Metaclass reference plans rename and blocks safe delete with role `metaclass` |
| 193 | Both visible `+freshName/` and `@freshName/` siblings produce one `resource_conflict` each in canonical order |
| 194 | Ignored package sibling is counted once as hidden while visible `@freshName` is shown |
| 195 | Both ignored siblings still refuse the rename with two hidden collisions and no paths or causes shown |
| 196 | Occupied `freshName.m` carries both causes first, followed by `+freshName` and `@freshName` |
| 197 | Ignored `freshName.m` counts as one hidden collision despite matching destination and sibling checks |
| 198 | Class-folder move reports the inner class file and destination class folder with both causes plus the package shadowing |
| 199 | Retry after an invalidated attempt discards attempt-1 filesystem collector state and reports each path once |
| 200 | Case-only rename `foo` -> `Foo` plans declaration/call edits and the `foo.m` -> `Foo.m` move without applying it |
| 201 | Renaming `helper` -> `taken` reports the single local declaration at `5:9` regardless of affected scope count |
| 202 | Appending an empty `extra` function does not duplicate the local `taken` declaration finding |
| 203 | Renaming `helper` -> `demo` reports the single primary declaration at `0:9` |
| 204 | Mixed file reports the local declaration at `5:9` plus separate bare-call findings at `10:4` and `10:13` |
| 205 | Nested `helper` -> `taken` reports only the sibling nested declaration at `4:13`, not an unrelated parent's nested function |
| 206 | File-level `helper` -> `taken` reports both distinct parent-nested declarations at `2:13` and `8:13` |
| 207 | Parameter `x` -> `taken` in `worker(x)` reports the enclosing parent's nested `taken` declaration at `1:13` |
| 208 | Nested `helper` -> `taken` plans edits for only its declaration and call site when only an unrelated parent declares nested `taken` |
| 209 | Retry after an invalidated attempt still reports the single local declaration without duplicates |
| 210 | File-level `helper` -> `freshName` plans edits for only its declaration and call site |
| 211 | Single `import pkg.taken` reports one `explicit_import` at `1:15` regardless of scope |
| 212 | Inherited parent `import pkg.taken` in a child reports one `explicit_import` at `1:15` |
| 213 | Mixed parent import plus four nested children reports `1:15` import then bare calls at `10:8` and `10:17` |
| 214 | Sibling `import pkg.taken` in two children reports separate `explicit_import` bindings at `3:19` and `6:19` |
| 215 | Parent `import pkg.taken` overridden by `import alt.taken` in `child1` reports `1:15` then `4:19` |
| 216 | Child parameter `x` renamed to `taken` reports the enclosing parent's `1:15` import |
| 217 | Quoted `import('pkg.taken')` reports one `explicit_import` at `1:16` |
| 218 | `import pkg.free pkg.taken` reports only the `taken` item at `1:24` |
| 219 | Parent import plus nested `taken` reports `explicit_import` at `1:15` then `nested_function` at `9:13` |
| 220 | Wildcard `import pkg.*` plans `helper` edits without an `explicit_import` conflict |
| 221 | Retry after an invalidated attempt discards attempt-1 binding state and reports the same three findings |
| 222 | Mixed import file renamed to `freshName` plans edits for `helper` only |
| 223 | Single parent parameter `demo(size)` reports one `variable` binding at `0:14` |
| 224 | Empty nested child inherits parent `size` binding at `0:14` without a second finding |
| 225 | `child1(size)` shadows parent `demo(size)` with two `variable` bindings at `0:14` and `2:20` |
| 226 | Mixed parent parameter, four children, and two bare calls reports `variable` at `0:14` then calls at `14:4` and `14:13` |
| 227 | Independent sibling parameters `child1(size)` and `child2(size)` report `2:20` and `4:20` |
| 228 | Repeated assignments `size = 1` and `size = 2` in parent report the earliest definition at `1:4` |
| 229 | Shared parent/child assignments report the parent definition at `1:4` once |
| 230 | Child parameter `x` renamed to `size` reports the parent parameter at `0:14` outside `affectedScopes` |
| 231 | `persistent size` reports the persistent declaration at `1:15` |
| 232 | `global size` reports the global declaration at `1:11` |
| 233 | `function size = demo()` reports the output declaration at `0:9` |
| 234 | `size.field = 1` reports only the first component `size` at `1:4` |
| 235 | Script assignment `size = 1` reports the script variable at `0:0` |
| 236 | Shielded child `child1(size)` allows renaming outer `x` to `size` with edits to `0:14` only |
| 237 | Retry after an invalidated attempt reports the same `0:14` variable and two calls |
| 238 | Mixed variable file renamed to `freshName` plans edits for `helper` only |
| 239 | `other.taken` before `pkg.oldFn` reports one `explicit_import` at `1:17` |
| 240 | `pkg.oldFn` before `other.taken` reports one `explicit_import` at `2:17` |
| 241 | Mixed `demo.m` and `side.m` reports four findings (`explicit_import`, `variable`, two `step1_variable_capture`) |
| 242 | Quoted `import('other.taken')` clash reports one `explicit_import` at `2:18` |
| 243 | Repeated `import other.taken` reports the first effective item at `2:17` |
| 244 | Parent import dispute inherited by child calls reports one parent `explicit_import` at `2:17` |
| 245 | Child `other.taken` override reports one `step2_exact_import_capture` at `4:8` |
| 246 | Parent `other.taken` with child `pkg.oldFn` reports two `step2_import_hijack` sites at `4:17` and `4:26` |
| 247 | Child `other.taken` shielding parent dispute reports parent `explicit_import` at `2:17` and child capture at `5:8` |
| 248 | Script `taken = 1` reports `variable` at `1:0` and two `step1_variable_capture` sites at `2:0` and `2:9` |
| 249 | Introduced import with nested `function taken()` reports one `nested_function` at `3:13` |
| 250 | Disputed `demo.m` and unique `side.m` report `demo.m:2:17` import plus two `side.m` hijacks |
| 251 | Private static method reports `explicit_import` at `12:25`, `variable` at `6:21`, and capture at `8:12` |
| 252 | Retry after resolver cache invalidation reports the same single `explicit_import` at `1:17` |
| 253 | Renaming `oldFn` to `freshFn` plans three edits and the `+pkg/freshFn.m` move |
| 254 | Private static method renamed to `freshFn` plans five replacements in one document edit |
| 255 | Indexed external `@Tray/holdItem.m` blocks `work` -> `holdItem` with one `method` binding at `0:9` |
| 256 | Serena-only exclusion of indexed `holdItem.m` keeps one `method` binding and reports one hidden collision |
| 257 | Disk-only excluded `holdItem.m` blocks an inline static method with one hidden `filesystem_shadowing` record |
| 258 | Private static inline method refuses disk-only excluded `holdItem.m` |
| 259 | Private instance inline method refuses disk-only excluded `holdItem.m` |
| 260 | Private inline property refuses disk-only excluded `holdItem.m` |
| 261 | Late-created excluded `laterOp.m` after planning returns stale with one hidden path |
| 262 | Late-created included `laterOp.m` after planning returns stale with the admitted path |
| 263 | Renaming `work` -> `freshOp` beside excluded `holdItem.m` plans one edit and seals fresh |
| 264 | Ordinary-folder `Tray.m` beside excluded `holdItem.m` still plans and seals |
| 265 | Class rename `Tray` -> `holdItem` reports the `method` binding then one resource conflict with both causes |
| 266 | Member rename to `Tray` with an explicit constructor reports one `class_name` at `0:9` |
| 267 | Member rename to `Tray` with an implicit constructor reports one `class_name` at `0:9` |
| 268 | Prototyped `holdItem` reports one `method` binding at the external implementation |
| 269 | Abstract `taken` prototype reports one `method` binding at the prototype identifier |
| 270 | Property rename to an accessor-backed property reports one `property` binding at its identifier |
| 271 | Renaming the accessor-backed property to a fresh name preserves all five edits |
| 272 | Retry after resolver-cache invalidation reports the same single `method` binding |
| 273 | Built-in `disp` matched by both default and package-root lookup contexts reports one `builtin_shadowing` destination conflict |
| 274 | Loaded Simulink model matched by both lookup contexts reports one `simulink_model_shadowing` destination conflict |
| 275 | Same path matched by both lookup contexts reports one `path_shadowing` destination conflict |
| 276 | Distinct paths in the two lookup contexts report two destination conflicts; excluding one path shows one visible and one hidden |
| 277 | `import package.sampleFunction` before `import package.*` reports one `step2_import_hijack` site at `4:4` |
| 278 | `import package.*` before `import package.sampleFunction` reports the same single `step2_import_hijack` site at `4:4` |
| 279 | Two affected calls under mixed imports report two `step2_import_hijack` sites at `4:4` and `4:13` |
| 280 | Serena-excluded mixed-import caller reports one hidden `step2_import_hijack` site with no caller details |
| 281 | Retry after resolver-cache invalidation discards attempt-1 destination and site state and reports only final-attempt conflicts |
| 282 | Conflict-free rename with mixed exact/wildcard-free caller plans edits and the `+package/freshFn.m` move |
| 283 | Mixed imports in one function and a wildcard import in another report `step2_import_hijack` at `4:4` then `step5_wildcard_reverse_capture` at `8:4` |
| 284 | Two calls share one wildcard-import ambiguity row beside one resolved call and one missing call; Serena reports three unresolved sites and two hidden drops without exposing `pkgB` |
| 285 | Named and position diagnostics share one report per source revision across five owners, repeat three pulls per operation, and observe a changed report |
| 286 | Committed `@Solo` → `@Fresh` folder move records one delete/create watcher batch and matching synchronization set, omits the transient inner path, preserves `@Solo2`, and rebinds the moved class and method |
| 287 | Dense rename emits one ordered edit batch per file, preserves CRLF, UTF-16 positions and an untouched literal through commit, then resolves the new declaration after synchronization |
| 288-293 | Field usages, sampled shapes and count-only shapes with built-in `error` and a returning workspace override. The override restores the second producer, every result is complete, sampled sites retain the consumer revision, and each operation sends one custom RPC. |
| 294-302 | Bind `setfield` as a built-in, admitted helper or excluded helper in field, sampled and counts modes. Preserve producer identity and project filtering with one request per operation. |
| 303-305 | A returning workspace `error` override permits persistent initialization to complete in all three modes. |
| 306-314 | Direct, admitted and excluded constructor operands retain their physical reader locations and counts without exposing excluded source. |
| 315-320 | A skipped `setfield` remains unresolved and a selected `zeros` override revokes the built-in non-cell proof in all three modes. |
| 321-329 | Nested throwing values, interrupted persistent guards and selected `assignin` effects propagate through field, sampled and counts responses. |
| 330-332 | A throwing `elseif` preserves the earlier live arm and its final reader in all three modes. |
| 333-335 | A later throwing `case` preserves the reader reached by an earlier matching arm. |
| 336-338 | A conditional throw in the middle of `&&` leaves no unreachable trailing field reader. |
| 339-341 | A conditionally reached `false` operand stops the remainder of its `&&` chain. |
| 342-344 | The mixed-operator control retains the live outer `||` reader as optional. |
| 345-347 | A throwing first `case` expression makes the following caller reader unreachable. |
| 348-350 | A throwing dynamic assignment key makes the following caller reader unreachable. |
| 351-353 | A throwing key during persistent initialization reports `mutated_persistent_storage`, excludes the later write and preserves count-only coverage. |
| 354-380 | Logical name binding (`paramF`), short-circuit conditional `&`/`|` (`ifAnd`, `throwOr`, `guardAnd`, `skip-body`, `skipBodyTrue`), grouped logical expressions (`nest`, `failAnd`) and helper throw summaries (`callNested`) propagate through field, sampled and counts responses. |
| 381-404 | `while` condition re-evaluation (`back-new`, `cont-head`, `mixed-head`, `unchanged`, `break-new`) with separate usage and shape expectations and guaranteed-nonempty `for`-loop entry (`forUsed`, `forWriteUsed`, `retFirst`) preserve exact counts, samples and consumption across all three modes. |
| 405-407 | Same-line field reads (`double`) preserve distinct UTF-16 start columns `(2, 6)` and `(2, 12)` in detailed usages, compact usages and sampled shapes while keeping counts mode free of samples. |
| 408-419 | Exact one-item and two-item loops (`rewrite-one`, `reverse-one`, `rewrite-two`, `exit-cond`) exclude impossible later visits and preserve conditional exits in both query directions and all three modes. |
| 420-431 | Empty, scalar and unit-step ranges (`read-empty`, `read-scalar`, `call-numThree`, `write-one`) share entry and termination facts between execution and helper summaries. |
| 432-440 | Small integer conditions (`if-skip`, `if-unary`, `while-0`) cover short-circuiting, unary negation and zero-trip loops. |
| 441-446 | Local `Inf` and `NaN` names (`formal-Inf`, `alias-NaN`) retain helper and alias reads instead of folding to built-in constants. |
| 447-452 | Dynamic loop keys (`keys-display`, `keys-conditional`) retain literal key sites after later key mentions and preserve conditional second-key consumption. |
| 453-455 | Non-BMP field examples (`cols-emoji`) preserve query and unresolved UTF-16 start columns in usages, sampled shapes and counts shapes. |
| 456-473 | Omitted and explicit handlers run only on error exits; return, break, continue, nested handlers and rethrow remain distinct, while caught writes retain partial ambiguity evidence. |
| 474-485 | Ordered literal switch comparisons skip missed and unreachable arms, stop later case effects after a match and retain unknown earlier alternatives. |
| 486-500 | Matrix columns, scalar strings and stepped integer ranges drive one exact iteration count for direct execution and helper termination. |
| 501-503 | Rebinding an alias on an unconditional branch removes stale original-key checks while retaining partial usage coverage and complete original-shape evidence (`state-if-after`). |
| 504-506 | A proven empty loop clears the old loop-variable origin without adding a reader or shape check to the original struct (`state-loop-empty`). |
| 507-509 | A later constructor inside an exact loop supplies the final read, while the original constructor remains complete and unconsumed (`state-loop-rebind`). |
| 510-515 | Exact-loop break, final continue and ordinary exit retain the last body assignment in both usage directions and both shape modes (`state-loop-break`, `state-loop-continue`). |
| 516-518 | Helper loop outputs retain the original producer and final caller reader with complete usage and required shape consumption (`state-loop-helper`). |
| 519-521 | A bound `assert(true)` returns normally, so its unreachable handler contributes no usage or shape reader (`state-assert-true`). |
| 522-524 | A bound `assert(false)` helper definitely throws, making the caller read unreachable without changing returning overrides or message-argument reads (`state-assert-helper`). |
| 525-527 | Literal-cell switch alternatives select only the matching producer and preserve eager operand throws and unknown alternatives (`state-switch-hit`). |
| 528-530 | Ordered helper switch analysis recognizes a throwing matching cell arm, so the caller read is unreachable (`state-switch-helper`). |
| 531-533 | A rectangular cell column executes one serial iteration, retaining the initial producer at the body read in both usage directions and shape modes (`state-for-col`). |
| 534-536 | A known empty cell skips its body and preserves complete original-shape evidence with no readers (`state-for-empty`). |
| 537-539 | A scalar struct `for` loop replaces a prebound loop variable so the later read credits only the iterated struct (`flow-prebound`). |
| 540-542 | A scalar struct `for` loop retains the iterated struct value for reads both inside the loop and after exit (`flow-scalar-double`). |
| 543-545 | Self-iteration `for s = s` captures the header struct before rebinding the loop variable (`flow-self`). |
| 546-548 | A scalar struct `for` loop interrupted by `break` retains the bound loop-variable value after exit (`flow-scalar-break`). |
| 549-551 | Rebinding the loop variable inside a scalar struct `for` loop supplies the post-loop read without consuming the original shape (`flow-rebind`). |
| 552-554 | An unknown-count serial `for` header clears any prior loop variable on the possible zero-visit exit, keeping usage partial and the prior shape unconsumed (`flow-unknown-input`). |
| 555-557 | A helper looping over an inline scalar struct constructor proves one iteration and makes the caller read unreachable (`flow-inline-in-helper`). |
| 558-560 | A helper looping over a local assigned a scalar struct constructor proves one iteration and makes the caller read unreachable (`flow-loop-in-helper`). |
| 561-563 | A conditionally assigned local read inside `try` can throw, recovering the conditional handler reader and optional shape consumption (`flow-maybe-local`). |
| 564-566 | Reading an explicitly cleared local inside `try` can throw, recovering the conditional handler reader and optional shape consumption (`flow-clear-local`). |
| 567-569 | Assigning a number on one arm and a struct on the other still definitely assigns the local, keeping the handler unreachable (`flow-maybe-src`). |
| 570-572 | Assigning a definitely assigned local before `error('stop')` passes only the post-assignment state to `catch` (`flow-direct`). |
| 573-575 | A possibly throwing call before a local reassignment passes only the pre-call state to `catch`, excluding the normal exit (`flow-after-call`). |
| 576-578 | A possibly throwing call before reassignment followed by `error('stop')` reaches `catch` with both producers and preserves `try_catch_ambiguous` (`flow-both`). |
| 579-581 | Throwing inside a loop after a local reassignment passes only the reassigned state to the enclosing `catch` (`flow-loop-throw`). |
| 582-584 | Rethrowing from an inner handler after a local reassignment passes only the reassigned state to the outer `catch` (`flow-nested`). |
| 585-587 | A complete branch join assigning the same scalar struct proves one visit and retains producer and unconditional reader (`visit-join-same`). |
| 588-590 | A complete branch join choosing between two scalar structs proves one visit, keeps both producers, and counts one unconditional reader (`visit-join-choice`). |
| 591-593 | A post-loop read after a joined scalar struct loop retains both producers and the unconditional reader (`visit-join-after`). |
| 594-596 | An `isfield` check inside a joined scalar struct loop resolves to the original producer with one unconditional check (`visit-join-check`). |
| 597-599 | A sibling dotted field write preserves scalar struct cardinality and the original field producer and reader (`visit-write-sibling`). |
| 600-602 | Replacing a field via a dotted write preserves scalar struct cardinality while attributing the read only to the new write (`visit-write-replace`). |
| 603-605 | Inline throwing after a joined scalar struct loop proves one visit and makes the later read unreachable (`visit-throw-local`). |
| 606-608 | Helper throwing after a joined scalar struct loop proves one visit and keeps the caller read unreachable (`visit-throw-helper`). |
| 609-611 | Helper throwing after a scalar-preserving dotted write proves one visit and makes the caller read unreachable (`visit-write-helper`). |
| 612-614 | Inline normal fallthrough from a single-visit scalar struct loop feeds the next throwing loop (`visit-second-local`). |
| 615-617 | Helper normal fallthrough from a single-visit scalar struct loop feeds the next throwing loop and makes the caller read unreachable (`visit-second-helper`). |
| 618-620 | Joining a scalar struct with `[]` models zero or one visit and keeps the body read conditional and optional (`visit-maybe-read`). |
| 621-623 | Joining a scalar struct with `[]` keeps the body `isfield` check conditional with complete coverage (`visit-maybe-check`). |
| 624-626 | A post-loop `isfield` check after a scalar-or-empty loop drops the prebound value and attributes only the scalar producer unconditionally (`visit-after-check`). |
| 627-629 | Rebinding the loop variable inside a scalar-or-empty loop supplies the post-loop check without checking the source struct (`visit-after-rebind`). |
| 630-632 | A scalar-or-empty loop with both a body read and a post-loop check marks the read conditional and the check unconditional (`visit-read-check`). |
| 634-643 | Server-owned `matlab/resolveTestImpact`: `billing.TestCase` vs `billing.Record` parity, two-hop `from_git_diff`, `perftest`/`uitest`/missing metadata, `TestParameterDefinition`/accessors/constructors, `@FolderTest`/nested helpers/abstract `runnable=false`, `functiontests`/scripts/empty files, `Worker`/events/`private/`/path-free ignored redaction/broken siblings, `Sealed` at `maxDepth`/open buffer/retry/second-seed `ContentModified`/disabled indexing, two-suite `TestSuite.fromFile` commands, and v54 rejection. |
| 644-651 | Struct-shape depth projection (`with-z-depth1`, `with-z-depth2`, `exact-depth1`, `exact-depth2` in `sampled` and `counts` modes): count only returned nodes against the 1,024-field limit when recursive visitors analyze deeper than `maxDepth`, retaining all 33 top-level fields with `truncatedByDepth` at depth 1 while preserving exact-fit and overflow behavior at depth 2. |

Release or roll back the two builds together.
