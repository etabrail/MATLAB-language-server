# Repeated MATLAB reference searches

The [batch study](reference-batches.md) found a 4.6% increase on the
first repeat pass with 32 callers. Two fresh comparisons of those
same versions gave a 1.9% decrease. We could not reproduce the sign.
We tested ways to reduce work on every search.

Against server `cf14329` and Serena `c0599bf1`, the updated pair
reduced the median on the first repeat pass from **8.297 to 7.161 ms**
(69 of 80 pairs). Across four repeat passes the median fell from
**7.935 to 6.902 ms** (270 of 320). First visits fell from **17.600
to 15.631 ms** (55 of 72). The
[paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_repeat_searches.md)
includes the controls, full live samples and client changes.

The [single-caller study](sparse-references.md) measures how
checking other names in the same scope affects first-visit p95
and the slowest request.

## Separate the server costs

The [individual requests](reference-scan-trials.csv) hold Serena at
`c0599bf1`. Each step starts from the preceding one. The table pools
repeat visits only. Each cell shows median / inclusive p95 in ms.
RPC includes stdio and JSON. Total includes client work.

| Change | Callers | Pairs | RPC before | RPC after | Total before | Total after | RPC wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Look up the leading name | 32 | 240 | 3.478 / 4.852 | 3.002 / 4.364 | 6.699 / 9.093 | 6.237 / 8.573 | 147 |
| Share private lookup | 32 | 240 | 2.911 / 4.264 | 2.576 / 3.986 | 6.023 / 7.624 | 5.562 / 7.661 | 149 |
| Share private lookup | 128 | 72 | 6.312 / 9.127 | 5.613 / 8.947 | 14.862 / 19.208 | 13.082 / 18.169 | 51 |
| Use the path batch | 32 | 320 | 3.456 / 5.570 | 3.218 / 4.615 | 6.771 / 9.067 | 6.535 / 8.603 | 194 |

1. **Look up the leading name** (`directA`, `directB`). Each caller
   invokes 40 different functions. For a public function outside a
   package, only its own leading identifier can match. Use its entry
   in each scope. Keep the general walk for qualified names, classes
   and methods. This cut median RPC by 13.7%. The total median moved
   in opposite directions in the two launch orders. We checked the
   complete change in both orders with live MATLAB.
2. **Share private lookup** (`folderA`, `folderB`, `folder128`).
   Sibling callers check the same private function for this target.
   Remember its canonical key or its absence per folder for one scan.
   Each new search checks the index again. Ordinary path resolution
   still uses the caller URI. Median RPC fell 11.5% at 32 callers
   and 11.1% at 128. The 32-caller total p95 rose by 0.037 ms.
3. **Use the path batch** (`batch`, `batchB`). The previous scan
   filled the path cache and then requested each result again. Use
   resolved paths and misses in request order. Keep individual
   resolution for batch errors and resolvers without batching.
   Check directories and private shadowing before accepting a hit.
   Median repeat RPC fell 6.9%. First-visit total medians were
   16.215 and 15.867 ms. The pilot advanced a running offset after
   each group. The final scan records the offset when it creates
   the group. An early match cannot move the next group's offset.

## Reproduce the comparison

Use Windows 11, MATLAB R2026b, Node 26.15.1 and Python 3.13.18.
The test machine had an Intel Core Ultra 9 285H. Use separate
checkouts with matching dependencies. For `direct`, apply only
the change in `ReferenceCandidates.ts` to `cf14329`. For `folder`,
also apply the private lookup changes in `WorkspaceReferenceScan.ts`.
Keep the original prefetch and group loop for this step. For the
last step use the complete scan. Build both live servers with
`npm.cmd run package`.

Run this example from Serena `c0599bf1`. Set the two server paths
to the matching checkouts. Swap the two pairs for the B run.
Each round alternates the first worker. Four warmups visit the last
four names. In the CSV, `visit` is zero for a new name. Each positive
value gives the repeat pass number. The driver checks complete
coverage, the expected sites and the full result across workers.

```powershell
$before = @('--pair','base','.',$baselineServer)
$after = @('--pair','direct','.',$directServer)
$work = @('--files',32,'--callers',32,'--stream',40,'--rounds',156)
uv run python scripts/compare_matlab_references.py @before @after @work --output directA.csv
```

Use the indexed harness above for both name and folder trials.
For `folder128`, use 128 files and callers, 36 targets and 104
rounds with `direct` first. For the batch trials use 32 files and
callers, 40 targets and 196 rounds. Add
`--matlab $env:MATLAB_PATH --interleave-live` for these two trials.
Launch `folder` first in `batch`. Compare only within each trial.
The indexed harness excludes the live MATLAB path batch.

## Checks

The production build completed with seven warnings. TypeScript,
ESLint and all 1,479 tests passed. The live bundle probe resolved
`bundleProbe.m` on protocol 56. The new test covers multiple sites,
different results by caller, an individual retry and a private
function added between searches.

```powershell
npm.cmd run package
.\node_modules\.bin\tsc.cmd --noEmit
npm.cmd run lint
npm.cmd test
node build/checkBundle.cjs --live
```
