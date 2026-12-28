# First reference search in a large workspace

The [previous study](few-hits.md) reduced the cost of repeated
searches. A new server still prepared every eligible file on its
first search. We measured that work separately from MATLAB startup
and parsing. We used server `7d7abc2` and Serena `5935aa3f` as the
baseline. The protocol stays at v56.

For 8,192 functions the final median fell from 119.304 to
27.987 ms. All 16 paired first searches improved on the populated
index. The implementation still checks every eligible key once
and can revisit files after path prefetch. Startup and parsing
dominate the live cold runs.

See the [70 pilot measurements](cold-reference-trials.csv) and
the [paired study and commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_cold_references.md).
The latter covers the final implementation and live MATLAB starts.
Compare variants within each trial. The indexed harness supplies
closed files and a fixed path map to the real navigation provider.
It removes live path lookup, startup and parsing from the request
timer.

## First trial

We expected repeated source lookup and scope analysis to account
for much of the first request. Each project had 4,096 ordinary
functions and one public target. We spaced the callers across the
directory. Projects `pilot0` through `pilot5` had 1, 2, 3, 4, 1
and 2 hits. We rotated three workers by one position per project.
Each worker handled two requests. Only the first was cold.

| Variant | First median / p95 ms | First RPC median ms | Wins vs base | Second median ms |
| --- | ---: | ---: | ---: | ---: |
| base | 70.350 / 87.394 | 67.202 | | 5.014 |
| direct | 60.671 / 78.787 | 58.088 | 5/6 | 5.703 |
| lazy | 31.016 / 35.407 | 28.227 | 6/6 | 5.394 |

- **Direct** used the normalized text of the indexed entry. This
  avoided another URI conversion and read through the navigation
  tracker. One request took 80.889 ms against 68.139 ms for base.
- **Lazy** also checked the text for dispatch and import names.
  Files without those names or an associated class could defer
  scope construction. This saved more time. The second request
  improved in only two of six pairs for either variant.

Reproduce this pilot with three `--pair` arguments in the order
shown in the CSV for round 1. Set `--files 4096 --callers N --spread
--warmups 0 --rounds 2`. Wins count lower total time within a
project and round. All p95 values use inclusive interpolation.

## Second trial

Lazy still built a line index for each file and visited most files
twice. We tested two further changes. Each worker handled one
request in a fresh process. We rotated launch order and used
`--files 4096 --sweep --fresh --rounds 8` with the three variants
in the order below. Each hit count occurred twice. This screening
run overlapped part of the separate live batch trial.

| Variant | Median / p95 ms | RPC median ms | Wins vs lazy |
| --- | ---: | ---: | ---: |
| lazy | 25.422 / 31.179 | 23.177 | |
| defer | 22.360 / 32.526 | 20.218 | 6/8 |
| revision | 18.186 / 22.470 | 15.953 | 7/8 |

- **Defer** stored the text and built line offsets and scopes on
  demand. It recorded ready files in the first pass until a file
  needed full analysis. The median fell. The p95 rose slightly.
- **Revision** also used the workspace snapshot for ordinary file
  reads. It kept individual tracking for class folders. It beat
  Defer in seven of eight rounds. We retained this approach for
  public function navigation. The final version exposes source
  text on each prepared file and uses the shared source index
  helper on first access.

## What the scan still checks

The fast path requires a navigation cache and the same eligible
set as the reference workspace. The server still visits every
eligible key on a cold search. A public function name must occur
in the text of a direct caller. A file can still affect the result
without spelling the name. Examples include an ambiguous import
and `feval(getenv("ENTRY_POINT"))`.

The text filter uses the analyzer's execution, path, control and
function-test names plus `save`. This covers `import` and `clear`.
A match anywhere, even in a comment, keeps full analysis. Update
this set when adding dispatch or import syntax. Missing source,
failed entries and associated class data retain their existing
analysis or coverage handling. An ordinary file can become a
candidate for another name. It retains its text, parse and place
in scan order.

The server checks the index revision, open documents, workspace and
mutation epochs, path and resolver state after scanning and again
before returning. It still tracks the selected source and the files
that supply results. Regression tests switch targets to reach a
script with two sites and a local shadow. Another test edits a
previously unrelated file during resolution and checks that the
result includes the new caller.

## Live indexing trial

We tested the hypothesis that fewer MATLAB calls would shorten
the wait for a first search. Both variants used the baseline server,
1,024 functions and four targets. We changed only Serena's
`workspaceIndexSourceBatchSize` from 100 to 400 for `batch`. Each
worker used MATLAB R2026b and a new data directory. A workspace
symbol request waited for analysis before the first reference.
Its time includes the lookup and any remaining index work.

| Hits | Symbol wait at 100, s | Symbol wait at 400, s | Start to result at 100, s | Start to result at 400, s |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 20.117 | 34.729 | 44.041 | 60.275 |
| 2 | 34.748 | 17.703 | 57.963 | 42.413 |
| 3 | 20.252 | 31.396 | 43.529 | 54.041 |
| 4 | 31.309 | 23.918 | 43.694 | 53.211 |

The second launch had a longer symbol wait in every pair. Some
launches overlapped other pilot or build work. The larger batch
won two of four symbol waits and only one start-to-result pair.
We kept 100. These measurements cannot isolate a batch-size effect.

Two earlier one-off probes used a single target and two callers.
An immediate request took 14.951 s after startup. In another
session the symbol request took 18.560 s and the first reference
took 1.761 s. The extra query changes the work and its timing.
We did not add it to normal searches.

## First path lookup

We suspected that the batch resolver spent much of its first call
building MATLAB maps. In a separate R2026b process we timed an
empty `containers.Map`, one write and a key check. We then timed
`resolveNameToPath` for a public function on the path and a batch
of four requests for the same name. The batch came last and used
the already loaded resolver. We checked all four paths.

| Pass | Map ms | Single resolver ms | Subsequent batch ms |
| --- | ---: | ---: | ---: |
| First | 17.941 | 1,334.106 | 175.345 |
| Second | 0.391 | 111.072 | 66.582 |

Map setup alone could not explain the first lookup. We separated
the release checks, execution context and file lookup in four
fresh MATLAB processes. We also timed `which` before or after that
sequence. Each process repeated the sequence once. These probes
use one public file and exclude the language server.

| Process | Pass | First operation | Release ms | Context ms | Resolve ms | which ms | Batch ms |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | Release | 400.729 | 4.747 | 443.946 | 0.698 | 132.771 |
| 1 | 2 | Release | 2.370 | 0.277 | 51.424 | 0.528 | 26.244 |
| 2 | 1 | which | 402.768 | 2.327 | 404.388 | 5.444 | 128.994 |
| 2 | 2 | which | 3.382 | 0.278 | 72.355 | 0.769 | 44.727 |
| 3 | 1 | which | 363.142 | 2.385 | 381.325 | 9.090 | 120.383 |
| 3 | 2 | which | 2.786 | 0.265 | 40.843 | 0.774 | 47.828 |
| 4 | 1 | Release | 287.100 | 4.315 | 265.655 | 0.385 | 86.297 |
| 4 | 2 | Release | 1.639 | 0.230 | 40.262 | 0.607 | 38.867 |

The first release checks and `resolveFile` each took hundreds of
milliseconds. Server startup already calls `isMATLABReleaseOlderThan`
in `initmatlabls.m`. The standalone first-call cost cannot be
assigned to a live reference request. `which` returned the same
path quickly in this fixture. We kept the existing resolver. A
single public file cannot establish that `which` preserves
contextual resolution, package fallback and shadowing.

To reproduce, add the server's `matlab` directory and a folder
containing a public `studyColdCallee.m` function to the path.
Use a fresh R2026b process for each order above. Set `firstWhich`
from the first operation column. Run this script twice per process.

```matlab
name = 'studyColdCallee';
item = struct('name', name, 'contextFile', fullfile(pwd, 'caller.m'));
wire = jsonencode(repmat(item, 1, 4));
if firstWhich
    t = tic;
    w = which(name);
    whichMs = 1000 * toc(t);
end
t = tic;
assert(~isMATLABReleaseOlderThan('R2023b') && ...
    ~isMATLABReleaseOlderThan('R2024a') && ~isMATLABReleaseOlderThan('R2024b'));
releaseMs = 1000 * toc(t);
t = tic;
ic = matlab.lang.internal.introspective.IntrospectiveContext.caller;
contextMs = 1000 * toc(t);
t = tic;
[found, resolved] = matlab.lang.internal.introspective.resolveFile(name, ic);
resolveMs = 1000 * toc(t);
if ~firstWhich
    t = tic;
    w = which(name);
    whichMs = 1000 * toc(t);
end
t = tic;
batch = jsondecode(matlabls.handlers.navigation.resolveNamesToPaths(wire));
batchMs = 1000 * toc(t);
assert(found && strcmp(w, resolved) && all(strcmp(batch.paths, resolved)))
disp([releaseMs, contextMs, resolveMs, whichMs, batchMs])
```
