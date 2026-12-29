# Slowest single-caller searches and wide reference batches

In four ordered runs with 104 targets, the slowest first search
fell **27.5%**. With 128 callers the median first search fell
**13.0%**. Ordered p95 rose against the last revision. Shuffling
the targets can increase the maximum.

The [prior study](sparse-references.md) reduced single-caller p95.
A first search could still wait for MATLAB to check 32 names.
With 128 callers, the same search could send 128 copies of one
name and receive the same path 128 times.

The [owner study](physical-owners.md) measures the cost of rebuilding
caller symbols on first visits and repeats.

## Trials with a fixed client

Use Serena `54bf0b58` and server `f31973c` as the control.
Only the server changes in these [trials](peak-trials.csv).
Each cell shows median / inclusive p95 / maximum in ms.
Use four warmups. Exclude them from both phases. Keep the same
MATLAB session for first visits and repeats. See the
[paired report](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_search_peaks.md)
for both final revisions, all warmups and the URI memory check.

| Trial | Callers | Targets | First visits per version | First, control | First, trial | Repeats, control | Repeats, trial |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `size` | 1 | 104 | 100 | 3.067 / 5.003 / 66.835 | 3.188 / 4.777 / 49.651 | 2.618 / 3.813 / 4.642 | 2.868 / 4.079 / 6.510 |
| `hoistA`, `hoistB` | 1 | 104 | 200 | 3.654 / 7.455 / 94.376 | 3.676 / 6.831 / 85.120 | 2.986 / 4.796 / 8.056 | 3.033 / 4.491 / 10.038 |
| `hoist36` | 1 | 36 | 32 | 3.561 / 4.581 / 39.734 | 3.783 / 5.155 / 55.563 | 3.271 / 4.535 / 5.029 | 3.226 / 4.853 / 5.851 |
| `share` | 128 | 36 | 32 | 25.294 / 30.377 / 35.980 | 23.754 / 29.979 / 34.570 | 15.847 / 18.724 / 56.838 | 15.882 / 20.877 / 55.330 |

### Reduce group size

In `size`, cap each group at 24 names. Keep the original fixed
boundaries. The control spent 65.439 ms of its 66.835 ms maximum
in the RPC. Its three slowest searches started at names 0, 32 and
64. The trial's four slowest searches started at 0, 24, 48 and
72. The maximum fell 25.7%, but the first-visit sum rose from
472.0 to 480.6 ms. Each extra group can add another MATLAB request.

### Check the release and folder once

On top of the 24-name limit, try the exact current-folder check
in `resolveOnPath` for multiple distinct names on R2024b or later.
Read the release and current folder once. Accept only a valid name
when built-in `which` returns that folder's exact M-file. Use the
ordinary resolver for other entries. The 104-name maximum fell in
both launch orders. On 36 names the maximum rose by 15.829 ms.
This trial did not isolate a further gain over smaller groups.
We removed the duplicate MATLAB logic.

### Share one answer among sibling callers

The MATLAB handler already resolves each distinct name once on
the active path. For a miss it uses only the caller's parent and
ancestors to find the fallback folder. If all pending entries
have one name and one parent, send only the first entry to MATLAB.
Decode its answer once. Give each caller its own cache key and
output slot. The trial won 24 of 32 first visits. Repeat median
rose by 0.035 ms.

The check runs after cache hits and duplicate keys leave the
batch. Mixed names and folders still use the full batch. Neither
the cache limit nor its invalidation rules change. The scan still
checks private functions and reports each call site. Errors remain
eligible for retry. There is no cross-request folder cache.

### Compare group counts

First balance the names under the cap of 24. With 104 names
the stride is 21. Four consecutive groups have 21 names and
one has 20. With 36 names both groups have 18. Use both updated
workers in these trials. The paired report provides the samples.

| First visits | Control median / p95 / maximum | Balanced, cap 24 |
| --- | ---: | ---: |
| Ordered, 104 targets, four launches | 3.776 / 6.203 / 84.113 | 3.806 / 6.489 / 63.654 |
| Shuffled, 104 targets, two launches | 3.963 / 6.135 / 68.267 | 3.893 / 6.147 / 133.016 |

Three of four ordered runs had a lower maximum. But this cap adds
a fifth group. In the shuffled stream, the warmups touched three
groups on both versions. Two groups still needed a MATLAB call
instead of one. The trial spent 130.889 of 133.016 ms in the RPC
for target 22. Its first-visit sum rose from 943.1 to 1,138.3 ms.
We dropped the smaller cap.

Keep the original limit of 32. For N leading names, compute
`ceil(N / 32)` groups. Divide N by this count and round up to
find the stride. The last group can be shorter. For 104 names
this gives four groups of 26. For 36 names it gives two groups
of 18. The previous fixed groups had 32 and 4. This distributes
the checks without creating another group. Apply the existing
sibling filter after selection.

Only the local Windows single-miss path requests extra names.
A successful extra lookup uses the same caller and path epoch.
The server still returns just the requested result. An isolated
lookup can still pay for unused names. Neither the group limit
nor the shared reply bounds MATLAB dispatch time.

### Final measurements

In the final paired runs, the 36-name maximum fell from 72.025 to
47.574 ms. P95 rose from 5.734 to 6.272 ms. On the 104-name stream
each of four launches had a lower maximum. The pooled maximum
fell from 142.510 to 103.333 ms. The first-visit sum fell
3.5%, but pooled p95 rose from 12.158 to 14.565 ms.

With shuffle seed 29 each worker had one uncached group after
warmup. The previous final group had only eight names. The new
one had 26. The maximum rose from 24.095 to 41.661 ms. P95 fell
from 5.570 to 4.958 ms. With a second seed (73), the last group
also remained uncached. The maximum rose from 27.857 to
53.543 ms. This is a cost of redistributing the checks.

At 128 callers, first-visit median fell from 27.005 to 23.504 ms
and p95 fell from 33.304 to 30.984 ms. The maximum rose from
34.632 to 40.129 ms. The repeat median fell from 15.401 to
14.897 ms. The new pair won 50 of 64 first visits.

Against the earlier ungrouped pair, single-caller p95 fell from
59.667 to 5.764 ms. Against the builds before repeat optimizations,
the 32-caller repeat median fell from 6.910 to 6.133 ms.
The paired report includes all launch orders and tradeoffs.

## Reproduce

Use the paired report's machine, setup and driver. Start with the
control server. For `size` and `share`, apply the changes to
`PathResolver.ts` only. Set `referenceGroupSize` to 24.
For `hoistA`, `hoistB` and `hoist36`, also apply the MATLAB
experiment above. Build each server with `npm.cmd run package`.
Give both workers the control client.

```powershell
$base = @('--pair','base',$baseClient,$baseServer)
$trial = @('--pair','small',$baseClient,$trialServer)
$work = @('--files',128,'--callers',1,'--spread','--stream',104,'--rounds',204)
$live = @('--matlab',$env:MATLAB_PATH,'--interleave-live','--include-warmups')
& $python scripts/compare_matlab_references.py @base @trial @work @live --output size.csv
```

Launch the trial first for `hoistA`, `hoist36` and `share`.
Use label `fast` for the MATLAB trials and `shared` for `share`.
Use 104 rounds for 36 targets. For `share`, set the caller count
to 128 and omit `--spread`. Each worker must return the same
reference results in every round.

## Checks

TypeScript, ESLint and all 1,483 tests passed. New cases cover
group boundaries, 128 sibling callers, independent scopes, mixed
fallback folders, invalidation and retries. The production build
reported the same seven warnings as the control. The live probe
resolved `bundleProbe.m` on protocol 56.

```powershell
npm.cmd run package
.\node_modules\.bin\tsc.cmd --noEmit
npm.cmd run lint
npm.cmd test
node build/checkBundle.cjs --live
```
