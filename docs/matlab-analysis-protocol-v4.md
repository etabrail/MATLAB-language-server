# MATLAB Analysis Protocol v4

## Overview

Custom MATLAB semantic analysis requests (`matlab/querySymbols` and the paired analysis/mutation endpoints) require exact protocol negotiation on `experimental.matlabAnalysisProtocol`:

```json
{
  "experimental": {
    "matlabAnalysisProtocol": {
      "version": 4
    }
  }
}
```

Both the client (Serena) and the server (`MATLAB-language-server`) accept and advertise only version `4`. Earlier versions (`1`, `2`, `3`), unknown versions, extra keys, and malformed values fail initialization with `InvalidParams` (`{ "retry": false }`). Standard LSP clients that omit `experimental.matlabAnalysisProtocol` initialize normally for standard LSP features and receive `InvalidRequest` for custom `matlab/*` methods.

No backwards-compatible v3 wire translator or fallback is supported. Both endpoints must be released and installed as a matched v4 pair.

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

## Paired Release Verification

Shared test vectors live in `tests/fixtures/matlab-source-revision-v4.json`. Before releasing either repository, rebuild the server bundle (`npm run package`) and execute the paired release gate from Serena (`scripts/verify_matlab_contract.py --server-repo <path-to-MATLAB-language-server>`), which validates both checkout SHAs and runs both the built-bundle stdio handshake and the real TypeScript producer-to-Python consumer contract tests with zero skips permitted.
