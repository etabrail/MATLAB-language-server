# Sparse references and test impact

See the [follow-up on one to four hits in large workspaces](few-hits.md).

Reverse searches repeatedly inspected the same declaration and
repeated scope analysis for scripts containing a single `feval`.
Fixing these costs helped test impact. Sparse reference results
depend more on how many distinct files the client must admit.

See the [1,060 timed requests](sparse-impact-trials.csv) and the
[client and live MATLAB results](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_sparse_impact.md).
This follows the [reference collection study](reference-collection.md).
The protocol stays at v56.

## Method

We compared the server at `c98c9c1` with incremental variants on
Windows 11 Pro, Intel Core Ultra 9 285H, Node 26.15.1 and Python 3.13.18.
Each pair ran in its own persistent process. The indexed harness used
the real provider and a controlled path resolver. It excluded MATLAB
startup and initial indexing. We warmed each worker four times and
rotated the first worker every round. Each round used the same project
and one request per variant. The client checked full result equality,
owners, locations, seed counts, coverage and every expected chain.

Times below show the median and inclusive p95 in milliseconds for
the synchronous RPC. That interval includes stdio and JSON handling.
It does not measure CPU time. Compare variants within a row. Separate
trials started different processes. A win means less time in the same
round. The raw file also records end-to-end and remaining client time.

## Inspect the declaration once

A Node CPU profile at 200 microsecond intervals put work in
`verifyAndScanEntries` and stdio writes. A separate count of incoming
JSON messages found 330 `goToReference` telemetry events across five
queries in the `prim` fixture. Each query visited the target and
32 public callers. Local inspection ran twice for each function.

| Trial | Rounds | Base | Once | Primary | Primary RPC wins over Base |
| --- | ---: | ---: | ---: | ---: | ---: |
| prim | 42 | 16.025 / 25.338 | 14.538 / 20.195 | 11.419 / 15.575 | 35 |
| dir | 30 | 23.321 / 38.855 | 19.434 / 24.994 | 13.999 / 18.418 | 28 |

1. **Once** uses the initial local result when the traversal supplies
   the workspace, configuration and path epoch. No indexing or path
   wait separates inspection from snapshot capture in this case.
   External uses still require resolution.
2. **Primary** also constructs the target from the public declaration
   at the selected position during a reverse traversal. This target
   only needs the declaration. It skips the local reference list.
   Methods, local functions and usage positions retain full inspection.
   The same five queries then produced five responses and zero
   `goToReference` events. No telemetry setting changed.

## Reduce file and dispatch work

| Trial | Rounds | Primary | Lean | Literal | Literal RPC wins over Lean |
| --- | ---: | ---: | ---: | ---: | ---: |
| dispatch | 36 | 14.022 / 24.791 | 12.671 / 20.967 | 9.164 / 12.777 | 33 |
| branch | 24 | 44.649 / 73.178 | 37.691 / 54.798 | 23.555 / 31.717 | 24 |

3. **Lean** records cached files during prefetch until the first
   file that needs preparation. It revisits the remaining suffix in
   order after any path lookup. The single-request dispatch map
   includes files that need a run or dispatch scan.
4. **Literal** also skips scope construction when a file needs only
   string dispatch. An unrelated final component cannot refer to a
   public function unless an exact import can replace the name.
   Dynamic calls still report gaps. Test selections and path changes
   keep their analysis. The new test changes one dynamic call between
   two cached tests and checks the complete selection order.

The same file preparation change gave mixed results for four direct
reference hits. With 512 functions (`fewpilot`, 60 rounds), Base and
Lean took 1.894 / 2.715 and 1.929 / 3.265 ms. With 2,048 functions
(`many`, 40 rounds), they took 3.485 / 4.623 and 3.278 / 4.682 ms.
Lean won 27 of 60 and 23 of 40 rounds respectively. These results
do not establish a general speedup for small result sets.

## Hold the final client fixed

The four-build trial in the paired study found a 6.1% total
regression for the server alone on 256 single-site callers.
We repeated this control in both startup orders with the updated
client. We also tested indirect impact with clustered and spread
caller names.

| Trial | First build | Base RPC | New RPC | New RPC wins | New total wins |
| --- | --- | ---: | ---: | ---: | ---: |
| serverWide | Base | 12.875 / 18.059 | 11.613 / 15.792 | 43/60 | 42/60 |
| serverSwap | New | 13.881 / 19.853 | 14.615 / 20.352 | 22/60 | 20/60 |
| serverImpact | Base | 11.550 / 16.030 | 8.355 / 10.203 | 61/64 | 62/64 |
| serverSpread | New | 14.688 / 20.018 | 11.555 / 14.565 | 44/48 | 41/48 |

The wide result changed direction. The updated server won 65 of
120 RPC comparisons and 62 of 120 total comparisons. Give the
client credit for the repeatable wide-search gain. For impact the
server reduced median RPC time by 27.7% for the clustered workload
and 21.3% for the spread workload. We kept the changes for impact.

The production build, TypeScript check, ESLint and 1,446 server tests
passed. Both builds reported seven webpack dependency warnings.
The client study includes live checks against both production builds.

## Reproduce the comparison

Use the [Serena driver](https://github.com/etabrail/serena/blob/main/scripts/compare_matlab_references.py)
from the matching follow-up. Install the same Node dependencies in
both server trees. Run from the updated Serena root with its Python
environment. Put the baseline and updated server in the indicated
sibling directories.

```powershell
$f = 'scripts/compare_matlab_references.py'
$b = '../base-MATLAB-language-server'
$m = '../MATLAB-language-server'
$ab = @('--pair','base','.',$b,'--pair','new','.',$m)
$ba = @('--pair','new','.',$m,'--pair','base','.',$b)
$wide = @('--files',256,'--callers',256)
$impact = @('--files',96,'--callers',32,'--sites',8,'--impact','--indirect')
python $f @ab @wide --rounds 60 --output serverWide.csv
python $f @ba @wide --rounds 60 --output serverSwap.csv
python $f @ab @impact --rounds 64 --output serverImpact.csv
python $f @ba --files 512 --callers 32 --spread --impact --indirect --rounds 48 --output serverSpread.csv
```

For the first six trials use the client Entry variant described in
the paired study. Start with Base. For Once, apply the target reuse
hunk in `CrossFileReferenceEngine.ts`. For Primary, add its other
hunks and `ReferenceTargetResolver.ts`. For Lean, add
`ReferenceFiles.ts`. For Literal, add `WorkspaceReferenceScan.ts` and
`ReferenceCandidates.ts`. The final code shares one cache validity
check between both passes. The pilots inlined that check in each
pass. Use the variant order in the tables. The driver rotates
through four warmups before round one.

| Trial | Other functions | Callers | Sites per caller | Test script |
| --- | ---: | ---: | ---: | --- |
| prim, dispatch | 96 | 32 | 8 | feval |
| dir | 256 | 64 | 1 | Direct |
| branch | 256 | 96 | 1 | feval |
| fewpilot | 512 | 4 | 1 | None |
| many | 2,048 | 4 | 1 | None |

`--files` excludes the target and the additional test scripts.
`--impact` adds one script per caller. `--indirect` uses `feval` in
each script. `--spread` distributes the callers by filename.
