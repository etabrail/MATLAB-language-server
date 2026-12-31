# Change Log

All notable changes to the MATLAB language server will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- `matlab/planMutation` can rename a function or class despite unresolved reference candidates if nothing indicates that they involve it. The response lists the places to check in the optional array `unresolvedCandidates`. The protocol version stays at 56. A client that rejects additional fields, such as an earlier Serena version, reports an error for such a rename and changes no files.
- `matlab/planMutation` and standard LSP rename can rename a class-based unit test, because MATLAB finds it by its base class. Deleting such a class still refuses with `class_based_unit_test_class`. Renaming any class lists text which contains its name in `unresolvedCandidates`, such as the argument of `isa`.
- Added the setting `MATLAB.indexCacheFolder`. If it is set, the server keeps the parsed code of the workspace in this folder and later sessions parse only files whose content or path changed. All files are parsed again after a change of the MATLAB version, the parser or `maxFileSizeForAnalysis`, or if the stored results are damaged. The stored results include the source code.
- Reference scans and class analyses look up the names of all files with one MATLAB call each instead of one call per name and file, which makes `matlab/planMutation` and reference searches faster.
- Raised the minimum MATLAB release to R2026a and limited the tests to Windows and Linux. Name resolution now follows only the rules of the supported releases. With an older or unknown release, `matlab/planMutation` refuses with `release_unavailable` and reference, implementation, field and test-impact results carry the `release_unavailable` limitation. Protocol v56 is unchanged, but the server no longer sends the causes `release_ambiguous` and `pre_r2026a_class_precedence`; a class folder on the MATLAB path is reported as `path_shadowing` or `step10_path_capture`.
- Bumped `experimental.matlabAnalysisProtocol` to version 56. Retired server-generated prose `reason` fields from all four remaining closed-code diagnostic/evidence wire records so the server emits only structured codes and Serena owns display explanations after project admission:
  - `matlab/resolveTestImpact` `TestImpactGap` omits `reason` (exact keys `{ stage, code }` plus optional mutually exclusive anchor `seedIndex` | `entityId` | `uri`) and deduplicates structurally by `(stage, code, anchor)`.
  - `matlab/referencesWithStatus` unresolved-owner `ReferenceSite` entries replace free-text `ownerReason` with closed `ownerIssue` (`source_unavailable`, `parse_error`, `out_of_bounds`, `ambiguous_callable`, `ambiguous_section`, `ambiguous_class`, `boundary_straddle`).
  - `matlab/fieldPathUsagesWithStatus` and `matlab/structShapeWithStatus` `FieldPathUnresolvedCandidate` wire records omit `reason` (exact keys `{ sourceId, range, expression, category, kind }`, matching v51's `ReferenceCandidateDiagnostic`) and deduplicate structurally by `(uri, kind, category, range, expression)`.
  - `matlab/resolveImplementations` `unresolvedSuperclasses` records replace free-text `reason` with closed `cause` (`failed_file`, `not_found`, `metadata_error`, `metadata_unavailable`).
  Only matched v56 peers are accepted; v55 and earlier are rejected.
- Added deterministic, cross-platform self-contained release archive packaging (`npm run package-release` / `build/buildReleaseArchive.cjs`), bundling `out/index.js`, `matlab/`, `chokidar`'s pure-JS runtime closure, `release-manifest.json`, and `.sha256` checksums, along with `build/checkBundle.cjs --entry` standalone verification and a `.github/workflows/release.yml` release workflow.
- Bumped `experimental.matlabAnalysisProtocol` to version 55. Added server-owned static test-impact selection (`matlab/resolveTestImpact`) classifying MATLAB test suites (`matlab.unittest.TestCase`, `matlab.perftest.TestCase`, `matlab.uitest.TestCase`, `TestParameterDefinition`, and `functiontests`) and running bounded reverse caller/subtype traversal against a single consistent workspace snapshot without executing user tests inside the MVM. Only matched v55 peers are accepted; v54 and earlier are rejected.
- Kept `experimental.matlabAnalysisProtocol` at version 55 while forwarding LSP `CancellationToken` into `matlab/querySymbols` (both in `server.ts` and the paired stdio harness) and racing its async indexing waits against `$/cancelRequest` via `raceWithCancellation`, aborting immediately with `LSPErrorCodes.RequestCancelled` without cancelling shared background indexing or emitting unobserved promise rejections.
- Added focused paired stdio harness bundling (`build/buildPairedHarnesses.cjs`) and preserved external class metadata and path caches across unmodified read-only `didOpen`/`didClose` cycles.
- Kept `experimental.matlabAnalysisProtocol` at version 54. Field analysis now resolves workspace functions before specializing `struct`, `setfield`, `getfield`, `rmfield`, `orderfields`, `isfield` and `fieldnames`, and persistent initialization uses the selected guard-call implementations. Scopes without serial `for` loops skip merge and key-list analyses, while loop scans share last-use indexes instead of copying suffix variable sets. Wire records and exact-version negotiation are unchanged.
- Bumped `experimental.matlabAnalysisProtocol` to version 53. Struct-shape nodes now omit default metadata, leaf child maps, empty sampled role arrays, and zero omission counts while Serena restores the complete public result. Only matched v53 clients are accepted and v52 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 52. `matlab/resolveOutgoingCalls` now stores each distinct unresolved issue and its ordered candidates once in a response-level `issues` table; physical sites reference those rows by `issueId`, and resolved sites omit the retired `kind` tag. Only matched v52 clients are accepted and v51 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 51. Reference searches and mutation refusals now share one unresolved-candidate wire record with exact keys `uri`, `range`, `expression` and `causeCode`; candidate-level server `reason` prose is no longer serialized. Only matched v51 clients are accepted and v50 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 50. Rename validation now centralizes proposed exact-import projection, Step 1/Step 2 lexical winners, and unedited bare-reference ranges per file and scope for each attempt. Caller and reverse-wildcard passes reuse those facts instead of scanning mixed exact-plus-wildcard scopes twice, while independent scopes retain their findings and existing conflict order. Wire record shapes are unchanged; only matched v50 clients are accepted and v49 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 49. Rename refusals now replace generic collision findings with two closed record types: `site_conflict` (`{kind, uri, range, cause}`, optional `relatedUri`) for caller/reference ranges and `destination_conflict` (`{kind, uri, cause}`, optional `relatedUri`, no `range`) for destination shadowing. Repeated default and package-root MATLAB lookups of the same built-in, loaded Simulink model, or path entry now report one destination conflict per `(cause, canonical uri, canonical relatedUri)` while preserving distinct paths and causes. Workspace scope collection and proposed exact-import projection are shared once per file and attempt across edited callers, reverse-wildcard files, and class members, so a renamed exact import suppresses reverse wildcard capture and reports one `step2_import_hijack` per affected call in either import order. `binding_conflict` and `resource_conflict` payloads and ordering are unchanged; generic top-level collision kinds are retired. Only matched v49 clients are accepted; v48 and earlier are rejected.
- Raised the minimum Node.js runtime to `>=26.0.0` with no support for older releases. The server now checks `process.versions.node` at startup and exits with code 1 and a clear stderr message on Node.js 25 or earlier. Updated the toolchain (`@types/node` `^26`, TypeScript `^5.8`, Mocha `^11`, `skipLibCheck` for third-party declarations) and CI matrix to Node.js 26; `CliUtils` now creates an isolated `yargs()` parser per call instead of mutating the shared singleton.
- Pinned local MVM bridge connections (`https://localhost:<port>/messageservice/async`) to IPv4 loopback (`127.0.0.1`) via a TLS `lookup` override while preserving `localhost` SNI/certificate verification, preventing immediate disconnects when `localhost` resolves only to IPv6 `::1`.
- Bounded `textDocument/documentSymbol`'s wait for MATLAB startup to 30 seconds and subscribed to `disconnected`, so a failed or stalled MVM attach returns `[]` instead of hanging indefinitely.
- Bumped `experimental.matlabAnalysisProtocol` to version 48. Class and class-member rename conflicts now emit ranged `binding_conflict` records (`class_name`, `method`, `property`, `event`, `enumeration_member`) at their exact owning declaration identifiers instead of file-only `class_member_collision`, `constructor_name_collision`, and `accessor_collision` records (which are retired). External methods report their concrete `@Class/method.m` implementation range (or prototype range when abstract/prototype-only), constructors share one `class_name` finding with the `classdef` identifier, and accessor-backed properties report one `property` finding. Inline class members in `@Class` folders now check `<@Class>/<newName>.m` directly on disk when no indexed declaration owns the name, refusing existing excluded method files as `filesystem_shadowing` and sealing an absent candidate path so late creation fails freshness validation (`rename_destination_changed`). Only matched v48 clients are accepted; v47 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 47. Exact-import rename validation now computes one shared per-scope projection of the proposed import binding (`absent`, `unique`, or `disputed`) instead of overwriting an alias map in import order. When a renamed direct import and a different pre-existing direct import claim the same name in one scope, the server reports the existing import once as a ranged `explicit_import` `binding_conflict` and stops Step 1/Step 2 lookup for dependent sites rather than blaming calls by import order. Same-scope variable and nested-function clashes on introduced direct imports (R2019b+) now emit ranged `variable` and `nested_function` `binding_conflict` records at their defining identifiers. `step2_exact_import_conflict`, `step2_exact_import_variable_conflict`, and `step2_exact_import_nested_fn_conflict` are retired; `step1_variable_capture`, `step2_exact_import_capture`, and `step2_import_hijack` remain per-call findings. Only matched v47 clients are accepted; v46 and earlier are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 46 (incorporating the proposed v45 import-binding work in a single cutover). Rename variable, explicit-import, and function-declaration conflicts now emit one ranged `binding_conflict` record (`{kind, bindingKind, uri, range}` with `bindingKind` in `variable`, `explicit_import`, `primary_function`, `local_function`, `nested_function`) per physical binding per attempt instead of repeating `local_scope_collision`, `import_collision`, or `function_conflict` for every affected scope. Variable conflicts resolve to the owner's parameter, persistent/global declaration, or earliest defining assignment (including shared nested bindings); explicit imports resolve to the winning effective exact import's last component at its original URI; bare-call `shadows_bare_reference` findings remain per occurrence. Only matched v46 clients are accepted; v44 and v45 are rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 44. Rename function collisions now emit one ranged `function_conflict` record (`{kind, functionKind, uri, range}`) per conflicting physical declaration per attempt instead of repeating `primary_function_collision`, `local_function_collision`, and `nested_function_collision` for every affected scope. Only matched v44 clients are accepted; v43 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 43. Rename filesystem conflicts now collect every matching sibling and group destination/sibling causes into one `resource_conflict` record per conflicting path (`{kind, uri, causes}`) instead of standalone `destination_exists` and `filesystem_shadowing` records. Only matched v43 clients are accepted; v42 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 42. Mutation refusals now report confirmed non-declaration references in `blockingSites` (`{uri, range, role}` plus `expression` for `string_dispatch` and `run_script`) for both rename and safe delete. Rename `collisions` now carries only name, layout, and precedence conflicts (`string_dispatch_reference` and `run_script_reference` are retired). Only matched v42 clients are accepted; v41 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 41. Every unresolved reference candidate now carries a closed `causeCode` (`script_execution` is replaced by `script_argument_uncertain`, `script_target_unresolved`, `script_effects_unverified`, `script_variable_conflict`, `caller_variable_conflict`, and `script_scope_uncertain`), shared by `matlab/referencesWithStatus` (which also keeps `reason`) and `matlab/planMutation` refusals (exact keys `uri`, `range`, `expression`, `causeCode`). Only matched v41 clients are accepted; v40 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 40. `matlab/referencesWithStatus` sites now carry one classified `role` (`declaration`, `identifier`, `import`, `metaclass`, `string_dispatch` or `run_script`) instead of `source` and `isDeclaration`, with one confirmed occurrence per physical file range shared by navigation, standard LSP, rename and safe delete.
- Bumped `experimental.matlabAnalysisProtocol` to version 39. `matlab/resolveOutgoingCalls` analyzed responses now store each resolved target once in `callees` and reference it from `{ calleeId, edgeKind, isVirtualDispatch }` edges. Only matched v39 clients are accepted; v38 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 38. `matlab/querySymbols` analyzed responses now group reachable symbols under revision-bearing `files` records instead of separate top-level `symbols` and `sources`, and wire symbols no longer repeat `uri`.
- Bumped `experimental.matlabAnalysisProtocol` to version 37. Definition, references, implementations, and outgoing-calls responses now group local entities under revision-bearing `files` records instead of separate top-level `entities` and `sources` tables, and local wire entities omit `uri`. Only matched v37 clients are accepted; v36 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 36. Ambiguous definition and outgoing-call results now use structured ambiguity codes and optional candidate evidence; empty candidate lists are valid. Only matched v36 clients are accepted; v35 is rejected.
- Bumped `experimental.matlabAnalysisProtocol` to version 35. The mutation plan token now carries one
  server-owned `resources` inventory (`files` and `directories`) instead of the v34 `touchedFileHashes`
  and `touchedDirectoryUris` lists, and rename and safe delete share one sealed-directory traversal.
  Only matched v35 clients are accepted; v34 is rejected.

### Fixed
- Terminated MATLAB when the server process exits because its client disappeared, without the LSP `exit` notification or while an LSP `shutdown` is still running. MATLAB previously kept running, indefinitely once the server had attached to it. On Windows, a child process that MATLAB had just started is terminated as well when the server ends while MATLAB is starting. It previously stayed behind and could show a "Fatal Startup Error" dialog.
- Kept protocol v56 unchanged while `rename` and `matlab/planMutation` check the code of App Designer apps (`.mlapp`) and live scripts (`.mlx`). A function, class or static method which such a file uses is refused with `blocking_references`, and its uses are listed in `blockingSites`. Files which cannot be read are listed in `failedFiles` with `references_incomplete`. The server never edits these files, and reference searches do not include them.
- Awaited a bounded MATLAB process-tree shutdown (`disconnectFromMatlabAndWait` / `shutdownAndWait`, with Windows `taskkill /T /F` escalation and mid-boot startup cancellation) during LSP `shutdown`, preventing orphaned MATLAB child processes and post-exit directory locks.
- Kept protocol v55 unchanged while isolating non-`.m` files (`.mlx`, `.mlapp`) from file-scoped `matlab/querySymbols` indexing, `DocumentIndexer` close re-indexing, and mutation-plan `closedFileHashes` so inspecting Live Scripts or App Designer files cannot poison `rename_symbol` or `safe_delete_symbol`, and surfaced `unverifiedFiles` diagnostics on `plan_unverified`.
- Kept protocol v55 unchanged while resolving MATLAB C++ built-in functions (`exist(name, 'builtin') == 5`) as verified `external` (`origin: "builtin"`) targets in `matlab/definitionWithStatus` at call and handle sites, enabling hover/help enrichment for built-ins.
- Kept protocol v55 unchanged while fixing struct-shape field counting, cyclic memo ordering, absent-subtree visitor guards, failed subtree taint propagation, and lazy call frames for cell element and payload reads.
- Kept protocol v54 unchanged while binding field reads to the active execution state, retaining exact-loop assignments through exits, pruning proven assertion and literal-cell switch paths, and deriving serial loop visits from rectangular cell columns.
- Kept protocol v54 unchanged while preserving handler reachability for composite and unary operations and deriving exact loop visits for character and string matrix literals.
- Kept protocol v54 unchanged while routing caught errors, returns and loop transfers through distinct field-analysis exits, pruning ordered literal switch arms, and deriving exact loop visits from matrix columns, scalar strings and signed stepped ranges.
- Kept protocol v54 unchanged while executing short exact `for` loops by iteration count rather than key substitution, folding small integer conditions, preserving local `Inf`/`NaN` bindings, and scoping known dynamic keys to loop bodies without later-use vetoes.
- Prevent stale document-symbol results and out-of-order cache updates while documents are being re-indexed (Addresses [mathworks/MATLAB-language-server#97](https://github.com/mathworks/MATLAB-language-server/issues/97))
- Return hierarchical document symbols with declaration-name selection ranges when supported by the client (Addresses [mathworks/MATLAB-language-server#95](https://github.com/mathworks/MATLAB-language-server/issues/95))
- Honor `context.includeDeclaration` for reference requests (Addresses [mathworks/MATLAB-language-server#96](https://github.com/mathworks/MATLAB-language-server/issues/96))

## [1.3.17] - 2026-12-15

- Applied patches for CVE-2026-140004, CVE-2026-140003, CVE-2026-140005, CVE-2026-140001, CVE-2026-140002, CVE-2026-140000, CVE-2026-137199, CVE-2026-137198, CVE-2026-137197, CVE-2026-140012, CVE-2026-140009

## [1.3.16] - 2026-11-12
- Applied patches for CVE-2026-110095, CVE-2026-110180, CVE-2026-110306, CVE-2026-110725, CVE-2026-112943, and CVE-2026-112946

## [1.3.15] - 2026-10-13

### Fixed
- Resolves issue with connecting to MATLAB R2026b on Apple Silicon. (Addresses [mathworks/MATLAB-extension-for-vscode#354](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/354))

## [1.3.14] - 2026-09-23

### Fixed
- Improved code suggestions when MATLAB is stopped in the debugger (Addresses [mathworks/MATLAB-extension-for-vscode#138](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/251))

## [1.3.13] - 2026-07-28

### Added
- Support for discovering and running MATLAB unit tests (Addresses [mathworks/MATLAB-extension-for-vscode#138](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/138))
- Improved logic for launching MATLAB on macOS systems

### Fixed
- Resolves errors that occur when the language server sends requests for features not supported by the client (Addresses [mathworks/MATLAB-language-server#88](https://github.com/mathworks/MATLAB-language-server/issues/88))

## [1.3.12] - 2026-06-15

### Added
- Improved formatting of warnings in output
- Support for the diary command (Addresses [mathworks/MATLAB-extension-for-vscode#186](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/186))

## [1.3.11] - 2026-05-08

### Added
- Support for semantic token resolution to improve syntax highlighting (Community contribution from @Gustaf-C - Addresses [mathworks/MATLAB-extension-for-vscode#45](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/45))

### Fixed
- Applied patches for CVE-2026-2950, CVE-2026-4800, CVE-2026-4867, CVE-2026-33228, CVE-2026-33671, CVE-2026-33672, and CVE-2026-39363

## [1.3.10] - 2026-04-02

### Fixed
- Applied patches for CVE-2026-32141

## [1.3.9] - 2026-03-09

### Fixed
- Resolves an issue starting MATLAB when the `HOME` environment variable is set to an invalid folder (Addresses [mathworks/MATLAB-extension-for-vscode#164](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/164))
- Applied patches for CVE-2025-13465, CVE-2025-68157, CVE-2025-68458, CVE-2026-2391, CVE-2026-27606, CVE-2026-27903

## [1.3.8] - 2026-01-09

### Added
- Support for using the pause button to pause in the debugger (Addresses [mathworks/MATLAB-extension-for-vscode#263](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/263))
- Improvements to symbol renaming, symbol highlighting, find references, and go to definitions as a result of advanced MATLAB program file indexing (Addresses [mathworks/MATLAB-extension-for-vscode#94](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/94))

### Fixed
- Changes the default value of `MATLAB.defaultEditor` to `true`
- Resolves issues with the `savepath` function by ensuring that MATLAB language server files are not saved to the MATLAB search path (Addresses [mathworks/MATLAB-extension-for-vscode#299](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/299))
- Resolves potential crashes when breakpoints are set
- Applied patches for CVE-2025-15284, CVE-2025-64718, and CVE-2025-64756

## [1.3.7] - 2025-11-12

### Fixed
- Resolves an issue with the previous version build. Does not include any changes to the language server's code or features.

## [1.3.6] - 2025-10-30

### Fixed
- MATLAB automatically closes after 5 minutes if the connection fails during startup, preventing leaked instances (Addresses [mathworks/MATLAB-extension-for-vscode#241](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/241))
- MATLAB now starts from the primary workspace folder, so that the `pwd` command returns the correct path during startup (Addresses [mathworks/MATLAB-extension-for-vscode#233](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/233))
- Resolves a crash that occurs when suppressing a linting diagnostic on a line with an existing comment (Addresses [mathworks/MATLAB-extension-for-vscode#280](https://github.com/mathworks/MATLAB-extension-for-vscode/issues/280))
- Applied patches for CVE-2025-58751 and CVE-2025-58752

## [1.3.5] - 2025-09-04

### Fixed
- Resolves issue where newly saved document contents are ignored during execution

### Added
- Support for highlighting all references to a selected function, variable, class, or class property

## [1.3.4] - 2025-07-31

### Added
- Support for document range formatting
- Document symbol model now include methods, properties, and enumerations for improved navigation

### Fixed
- Resolves a crash that occurs when language server is used over stdin/stdout
- Resolves issue where language server stops working after calling `restoredefaultpath`
- Applied patches for CVE-2023-44270, CVE-2024-11831, CVE-2025-27789, CVE-2025-30359, CVE-2025-30360, CVE-2025-32996, and CVE-2025-5889

## [1.3.3] - 2025-05-15

### Added
- Support for debugging P-coded files when the corresponding source file is available

### Fixed
- Resolves potential crashes when using code completion in files without a .m file extension

## [1.3.2] - 2025-03-06

### Fixed
- Resolves errors with adding workspace folders to the MATLAB path on macOS and Linux systems

## [1.3.1] - 2025-01-23

### Added
- The language server keeps the MATLAB path in sync with the client workspace, improving code navigation, completions, and execution

### Fixed
- Resolves errors with document formatting when using with MATLAB R2025a
- Resolves errors with execution and debugging when using with MATLAB R2022a

## [1.3.0] - 2024-12-18

### Notice
- The MATLAB language server no longer supports MATLAB R2021a. To make use of the advanced features of the extension or run and debug MATLAB code, you must have MATLAB R2021b or later installed.

### Added
- Debugging support
- Include snippets defined within MATLAB (requires MATLAB R2025a or later)

### Fixed
- Use default values when settings are missing from configuration
- Patches CVE-2024-52798

## [1.2.7] - 2024-11-07

### Added
- Allow specifying the maximum file size for code analysis through the `maxFileSizeForAnalysis` setting
- Linting support in untitled files and in MATLAB files with different file extensions

## [1.2.6] - 2024-09-20

### Fixed
- Patches CVE-2024-43788
- Resolves issue preventing code navigation and variable renaming for variables followed by a matrix operation (e.g. `x.^2`)

## [1.2.5] - 2024-08-16

### Added
- Symbol rename support

### Fixed
- Leading or trailing whitespace in `installPath` setting is ignored when connecting to MATLAB

### 1.2.4 
Release date: 2024-07-12

### Added
- Improvements to code folding (requires MATLAB R2024b or later)

### Fixed
- Allow connection to MATLAB when a single quote appears in the extension installation path
- Resolve error with code navigation when using with MATLAB R2024b

## [1.2.3] - 2024-06-14

### Notice
- The MATLAB language server will no longer support MATLAB R2021a in a future release. To make use of the advanced features of the extension or run MATLAB code, you will need to have MATLAB R2021b or later installed.

### Added
- Added a system to detect if the connected MATLAB release is supported by the language server. This will inform the client, which may display a notification to the user about this.

### Fixed
- Resolved issue with connecting to Intel MATLAB installation on Apple Silicon machines
- Resolved error if MATLAB process is killed unexpectedly
- Fixed bug where "never" startup timing was ignored

## [1.2.2] - 2024-05-17

### Fixed
- Resolved packaging failure on Mac
- Resolved connecting to MATLAB in proxy environment
- General bug fixes

## [1.2.1] - 2024-04-04

### Added
- Supports connecting to MATLAB when the New Desktop for MATLAB is enabled

### Fixed
- Fixed launching App Designer and Simulink through MATLAB code execution

## [1.2.0] - 2024-03-05

### Added
- Code execution support

### Fixed
- Prevent responses from MATLAB being intercepted by the incorrect request callback
- Fixed linting diagnostic suppression with MATLAB R2024a 

## [1.1.8] - 2024-01-16

### Fixed
- Fixed linting with mlint on Windows
- Fixed regression with code navigation when using with MATLAB R2024a

## [1.1.7] - 2023-12-06

### Fixed
- Fixed code navigation when using with MATLAB R2024a
- Handle symbolic link to MATLAB when linting with mlint (Thanks @MoetaYuko!)
- Handle maca64 architecture when linting with mlint (Thanks @tiagovla!)

## [1.1.6] - 2023-10-11

- Add support for MATLAB sections in the documentSymbol (outline).

## [1.1.5] - 2023-09-13

### Fixed
- Fixed issue connecting to MATLAB with Node.js&reg; version 18 and later.

## [1.1.4] - 2023-08-14

### Fixed
- Patched CVE-2023-26136 and CVE-2022-25883

## [1.1.3] - 2023-07-10

### Fixed
- Diagnostic suppression should be placed at correct location when '%' is contained within string
- Improved navigation to files inside MATLAB packages within the VS Code workspace but not on the MATLAB path
- Prevented navigation to private/local functions from other files
- MATLAB sign-in is no longer blocked on Windows

## [1.1.2] - 2023-05-31

### Fixed
- Improves responsiveness of documentSymbol support
- Clear linting diagnostics from closed files
- MATLAB should launch with `onDemand` setting

## [1.1.1] - 2023-05-12

- Resolves linting errors

## [1.1.0] - 2023-05-12

- Add support for documentSymbol (outline).

## [1.0.0] - 2023-04-26

- Initial release.
