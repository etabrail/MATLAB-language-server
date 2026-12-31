# MATLAB language server
[![Open in MATLAB Online](https://www.mathworks.com/images/responsive/global/open-in-matlab-online.svg)](https://matlab.mathworks.com/open/github/v1?repo=mathworks/MATLAB-language-server)

MATLAB&reg; language server implements the Microsoft&reg; [Language Server Protocol](https://github.com/Microsoft/language-server-protocol) (LSP 3.17) for the MATLAB language. This maintained fork extends the upstream MathWorks server with **MATLAB Analysis Protocol v56** (`experimental.matlabAnalysisProtocol`) for source-revision-verified semantic navigation, cross-file struct dataflow analysis, transactional refactoring, and static test-impact selection in paired clients such as [Serena](https://github.com/etabrail/serena).

MATLAB language server requires MATLAB version R2026a or later and Node.js version 26.0.0 or later (`node >= 26.0.0`). It is tested on Windows and Linux; macOS may work but is not tested. With an older MATLAB release, the server refuses to rename and delete symbols and marks search results as incomplete. Older Node.js releases are not supported and the server exits at startup when run on them. Run the language server only in trusted workspaces.

## Standard LSP Features Implemented
Standard LSP clients can connect without negotiating the custom analysis protocol and use the server's LSP 3.17 features:
* Code diagnostics (pull & push) — [textDocument/diagnostic](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_pullDiagnostics), [publishDiagnostics](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_publishDiagnostics)
* Quick fixes & code actions — [codeActionProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_codeAction)
* Document & range formatting — [documentFormattingProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_formatting), [documentRangeFormattingProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_rangeFormatting)
* Hover documentation — [hoverProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_hover)
* Code completions — [completionProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_completion)
* Function signature help — [signatureHelpProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_signatureHelp)
* Go to definition — [definitionProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_definition)
* Go to implementation — [implementationProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_implementation)
* Go to references — [referencesProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_references)
* Type hierarchy — [typeHierarchyProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_prepareTypeHierarchy)
* Hierarchical document symbols & workspace symbols — [documentSymbolProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_documentSymbol), [workspaceSymbolProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#workspace_symbol)
* Symbol rename — [renameProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_rename) (advertised when the client supports `workspace.workspaceEdit.documentChanges`)
* Code folding — [foldingRangeProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_foldingRange)
* Document highlights — [documentHighlightProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_documentHighlight)
* Semantic tokens — [semanticTokensProvider](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_semanticTokens)

## MATLAB Analysis Protocol v56 (Paired Clients)
Clients that negotiate `experimental.matlabAnalysisProtocol: { "version": 56 }` during LSP `initialize` gain access to source-revision-verified (`textUtf8Sha256` / `rawByteSha256`) custom endpoints with explicit completeness coverage:
* **Authoritative symbol catalog (`matlab/querySymbols`):** Logical and physical symbol trees supporting `+package` and `@Class` dotted selectors, coverage diagnostics, and cooperative LSP cancellation (`$/cancelRequest`).
* **Source-bound navigation (`matlab/definitionWithStatus`, `matlab/referencesWithStatus`, `matlab/resolveImplementations`, `matlab/resolveOutgoingCalls`):** Reference role classification (`declaration`, `identifier`, `import`, `metaclass`, `string_dispatch`, `run_script`), `arguments (Output)` return-type inference, structured ambiguity/unresolved evidence, and verified external targets (`file`, `metadata`, `builtin`).
* **Cross-file struct dataflow (`matlab/fieldPathUsagesWithStatus`, `matlab/structShapeWithStatus`):** Traces producers, readers, and `isfield` checks across functions, `arguments` Name-Value blocks, and persistent caches with snapshot-keyed caching.
* **Transactional refactoring (`matlab/planMutation`, `matlab/validatePlanFreshness`, `matlab/syncAfterWorkspaceMutation`):** Plans renames (including primary-function files and `@Class` folders) and safe deletions with MATLAB shadowing/collision detection and TOCTOU resource-inventory verification. Refuses to rename or delete a function, class or static method which an App Designer app (`.mlapp`) or a live script (`.mlx`) uses.
* **Static test-impact selection (`matlab/resolveTestImpact`):** Server-owned classification of `matlab.unittest.TestCase` / `perftest` / `uitest` classes and `functiontests` suites with bounded reverse caller/subtype traversal, without executing user tests inside the LSP MVM.

See [docs/matlab-analysis-protocol.md](docs/matlab-analysis-protocol.md) for the complete protocol v56 specification.

## Building, Packaging & Verification
```bash
npm ci
npm run package
```

`npm run package` emits the production bundle at `out/index.js` (which runs alongside this repository's `matlab/` helper directory and `node_modules/`).

To build a deterministic, cross-platform, self-contained v56 release archive (`dist/matlab-language-server-v56-<version>.tar.gz`, `.sha256`, and `.manifest.json`) bundling `out/index.js`, `matlab/`, and the external runtime packages listed in `webpack.config.js` with their production dependencies:

```bash
npm run package-release
```

To run lint, type checks, unit tests, and the live bundle handshake check (against either the workspace build or an extracted standalone archive):

```bash
npm run lint
npm run test-compile
npm test
node build/checkBundle.cjs --live
node build/checkBundle.cjs --entry /path/to/extracted/out/index.js --live
```

### Building the MATLAB communication client

MathWorks ships the Node manager as JavaScript with declarations in [v1.3.17](https://github.com/mathworks/MATLAB-language-server/tree/4591058611d202324f727209059662b96f4edf4a/src/lifecycle). That checkout has no manager source or build script. This fork implements the same interface in [MatlabCommunicationManager.ts](src/lifecycle/MatlabCommunicationManager.ts). The MATLAB-side helper stays unchanged.

`npm run build-client` bundles the Faye client from the locked npm sources. It applies the [transport patches](build/patches) in memory. They keep IPv6 brackets in CONNECT requests, remove them from socket addresses and omit TLS SNI for IP addresses. They also stop pending requests and retries when a MATLAB session closes. The build and test commands run this step automatically. Run it before using the TypeScript entry point directly. Leave `faye.generated.cjs` untracked.

### Checking an upstream update

Run the following commands before merging a trusted MathWorks revision. The first argument is the last reviewed upstream release. The second is the candidate Git ref.

```bash
git fetch --no-tags https://github.com/mathworks/MATLAB-language-server.git refs/tags/v1.3.17:refs/remotes/mathworks/v1.3.17 refs/heads/main:refs/remotes/mathworks/main
npm run check-upstream-client -- refs/remotes/mathworks/v1.3.17 refs/remotes/mathworks/main
```

The checker reads both revisions from Git. It compares the candidate declarations with the fork's public types. It also compares the two upstream releases for changes to declarations, session startup, proxy handling, `matlab/initmatlabls.m` and `matlab/+matlabls/+internal/CommunicationManager.p`.

The checker runs the candidate JavaScript and the fork in separate Node processes with simulated MATLAB and network calls. It compares launch arguments, environment settings, authentication, endpoints, WebSocket upgrade requests, lifecycle events and Bayeux messages over long polling. It does not need a MATLAB license.

The [compatibility workflow](.github/workflows/matlab-compatibility.yml) checks the fork against the reviewed release on pull requests and pushes to `main`. Weekly and manual runs compare the reviewed release with MathWorks `main` and test that candidate against the fork. A failure reports the differences for review. Inspect changed MATLAB helpers with the live bundle check. The simulation does not inspect P-code, verify behavior inside MATLAB or exchange WebSocket frames.

Keep the upstream `.js`, `.d.ts` and `.js.LICENSE.txt` manager files deleted when merging. If a dependency update changes a patched transport, review its source and update or retire the patch. Run `npm run package`, `npm test` and the live bundle check. After reviewing a new release, update `REVIEWED` in the workflow and the example above.

### Pairing with Serena
Configure either the built entry script or a SHA-256-verified self-contained release archive in Serena's global `~/.serena/serena_config.yml`:

```yaml
ls_specific_settings:
  matlab:
    server_script: /absolute/path/to/MATLAB-language-server/out/index.js
    # Or use a verified self-contained release archive instead of server_script:
    # server_archive: /absolute/path/to/matlab-language-server-v56-1.3.17.tar.gz
    # server_archive_sha256: <64-char-hex-sha256>
    index_workspace: true
```

Both Serena and this server enforce exact protocol version matching (`v56`). Update and rebuild both checkouts together when upgrading protocol versions.

### Local document indexing

With a local MATLAB R2026b session, the server can index new and changed scripts, functions and classes in process.
It tracks nested sections, anonymous functions, dynamic fields, chained indexing, and global and persistent variables.
It indexes input, output and repeating arguments blocks, including name-value groups, validators and defaults.
It supports functions with implicit endings and direct members of `@Class` folders.
Class indexing covers typed properties and initializers, accessors, events, enumerations, method prototypes and superclass calls.
It uses the packaged WebAssembly builds of Tree-sitter and the MATLAB grammar.
Run `npm run project-install-clean` after updating an existing source checkout.
The release archive includes both runtimes.

MATLAB handles workspace batches, path resolution and calls to `load` without an output.
Unsupported syntax, ambiguous bindings, parser errors, and files over 32 Ki UTF-16 code units go to the MATLAB document handler.
Other MATLAB releases and remote sessions use the existing MATLAB path.
To disable local parsing for comparison, set `MATLABLS_LOCAL_PARSER=off` before starting the server.

## Clients
MATLAB language server supports these editors and agent clients:
* Serena — [etabrail/serena](https://github.com/etabrail/serena) (paired Analysis Protocol v56 client for LLM coding agents)
* Emacs — [Emacs-MATLAB-Mode](https://github.com/mathworks/Emacs-MATLAB-Mode)
* Neovim — [nvim-lspconfig](https://github.com/neovim/nvim-lspconfig)
* Visual Studio&reg; Code — [MATLAB extension for Visual Studio Code](https://github.com/mathworks/MATLAB-extension-for-vscode)
* Zed — [MATLAB support for Zed](https://github.com/zed-extensions/matlab)

## Release Notes
See [CHANGELOG.md](CHANGELOG.md) for full release notes and MATLAB Analysis Protocol version history.
