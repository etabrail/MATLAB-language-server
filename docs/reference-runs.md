# Reduce latency for MATLAB reference searches

See [the follow-up study](reference-collection.md) for collection and lookup costs.

The 5,120-site search took **61.574 ms at p95** with the new pair.
The control took **141.991 ms**. These are warm requests through the
production server and MATLAB R2026b. Each build ran four sessions of
40 queries. The median RPC fell from 29.016 to 18.379 ms.

Use the [Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_reference_tail.md)
for the session order, client costs, mixed versions and complete results.
The [results for 538 requests](reference-run-summary.csv) cover the trials below.
The [378 individual samples](reference-run-trials.csv) cover the
`collect`, `one`, `packing` and `exceed` trials.
The [previous study](reference-lookups.md) reduced repeated path lookups.

## Can we collect occurrences faster?

We profiled the indexed navigation harness during a run of 20 measured
queries with 80 callers and 64 distinct sites per caller. The Node CPU
profile used a 200 microsecond interval. It attributed 118 samples to
`ReferenceOccurrenceCollector.record` and 69 to `isSuppressedByRunInjection`.
We used the profile to select two trials. We disabled profiling for timing.

We held the Serena client fixed at the `site` pilot described in the
paired study. Each cell gives median / inclusive p95 RPC time in ms.
The RPC includes request and response transfer over stdio and JSON
decoding. It cannot isolate CPU time in the server.

| Trial | Sites | Rounds | Control | Guard | Direct |
| --- | ---: | ---: | ---: | ---: | ---: |
| collect | 80 × 64 | 36 | 31.253 / 36.563 | 32.676 / 36.103 | 27.666 / 34.175 |
| one | 256 × 1 | 24 | 15.272 / 23.033 | 14.295 / 19.825 | 14.292 / 18.686 |

1. **Guard.** Skip the lookup key when the script injection map is
   empty. This won only 13 of 36 RPC comparisons against the control
   on the target workload. We dropped the guard.
2. **Direct.** Start from Guard. Compute the occurrence key first.
   Check role precedence before building a record. Reuse a canonical
   location and store the expression for literal dispatch and script
   calls. This won 33 of 36 RPC comparisons against Guard and 27 of 36
   against the control. We kept the change to the collector. The
   `one` trial showed little difference between Direct and Guard.

With the control client and the final server alone, median RPC fell
from 31.957 to 31.021 ms in `factor`. The server alone won 30 of 60
comparisons of total time. Its p95 rose from 147.437 to 151.325 ms.
This did not solve the latency problem.

## Can we send fewer JSON objects?

A file can contain many calls with the same role and owner. Encode
each consecutive sequence as one run with a flat array of UTF-16
coordinates. Keep all four coordinates for each site. Retain file
order, physical owners and unresolved owner codes. This changes only
the negotiated [reference response](matlab-analysis-protocol.md#matlabreferenceswithstatus).
The server still resolves and checks individual occurrences before
encoding them. Standard LSP operations and default v56 clients keep
their existing responses.

We held the updated server fixed. The `sites` client used the default
response and cached 8,192 individual sites. The `runs` client requested
runs and cached the same number of individual sites. The `blocks`
client requested runs and cached up to 256 blocks of 64 sites. Each
pilot used a separate 4,096-entry range cache for entity coordinates.
We measured the whole request to include the cost of unpacking.

| Trial | Callers × sites | Rounds | Client | RPC median / p95 (ms) | Total median / p95 (ms) |
| --- | ---: | ---: | --- | ---: | ---: |
| packing | 80 × 64 | 42 | sites | 32.529 / 39.378 | 71.093 / 83.226 |
| packing | 80 × 64 | 42 | runs | 21.074 / 26.790 | 46.117 / 55.535 |
| packing | 80 × 64 | 42 | blocks | 22.239 / 28.210 | 49.160 / 56.215 |
| exceed | 96 × 96 | 24 | sites | 50.101 / 65.377 | 143.333 / 217.727 |
| exceed | 96 × 96 | 24 | runs | 35.363 / 41.948 | 92.569 / 170.094 |
| exceed | 96 × 96 | 24 | blocks | 31.573 / 42.630 | 66.575 / 88.178 |

Both run decoders beat `sites` in 40 of 42 rounds at 5,120 sites.
Individual sites had the lower median here. At 9,216 sites the
individual cache could no longer hold a full scan. Blocks won 23 of
24 comparisons against individual sites. We chose blocks for the
paired build.

## Does the collector still help with runs?

The `isolate` trial in the paired study compared the new pair with
`encoding`, which used the original collector and the new run format.
The direct collector cut median total time from 43.593 to 37.536 ms,
but total p95 rose from 57.940 to 67.483 ms. RPC p95 fell from
26.224 to 23.175 ms.

We reversed the starting order and timed Python collections for
80 rounds (`collector`). Both builds used runs and the final client.

| Collector | Median RPC | RPC p95 | Median total | Total p95 | Total p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original (`encoding`) | 15.276 | 22.469 | 33.558 | 53.239 | 109.570 |
| Direct (`new`) | 16.241 | 22.198 | 36.915 | 55.687 | 102.886 |

Each build had three requests with a full Python collection.
Direct won 39 of 80 total comparisons. We retained the direct
construction because it avoids intermediate records and improved
the original collection trial. We found no consistent gain from
that change alone once both peers used runs. Both comparisons
showed a higher total p95 for Direct. The large paired speedup
depends on the compact response and client changes.

## Repeat the trials

Use MATLAB-language-server `ccd75d3` as the control (`base`) and
Serena `39ffbab5` as the client starting point. Use the paired study
for the driver, environment, input checks and timing rules. Install
Node dependencies in each server worktree.

For `guard`, check `scriptInjectedVarsAfterRunByScope.size` before
the lookup in `ReferenceBindings.ts`. When it is zero, use `undefined`
for `afterRuns`. For `direct`, also take `ReferenceOccurrences.ts` from
this revision. Both still send default v56 sites. Use the client
variants described above. From the Serena tree, run these commands
with the indicated sibling directories.

```powershell
$f = 'scripts/compare_matlab_references.py'
$m = '../MATLAB-language-server'
$site = '../serena-site'
$big = @('--files',80,'--callers',80,'--sites',64,'--vary-columns')
$a = @('--pair','guard',$site,'../guard','--pair','direct',$site,'../direct','--pair','base',$site,'../server-control')
$d = @('--pair','runs','../serena-runs',$m,'--pair','blocks','../serena-blocks',$m,'--pair','sites',$site,$m)
python $f @a @big --rounds 36 --output collect.csv
python $f @a --files 256 --callers 256 --rounds 24 --output one.csv
python $f @d @big --trace-gc --rounds 42 --output packing.csv
python $f @d --files 96 --callers 96 --sites 96 --vary-columns --trace-gc --rounds 24 --output exceed.csv
```

For `collector`, copy the final server to `../original-collector`.
Restore only `src/indexing/ReferenceOccurrences.ts` from the control.
Use the updated driver and client for the following comparison.

```powershell
python $f --pair new . $m --pair encoding . ../original-collector @big --rounds 80 --trace-gc --output collector.csv
```

The first two trials used the control driver. The encoding pilots used a
diagnostic copy with Python collection times and range cache counters.
In the pilot samples, `hits` and `misses` count only entity range
lookups because reference sites bypass `_navigation_range`.
The summary gives the number of requests with a generation 2
collection where we recorded it. Empty cells indicate no tracing.
