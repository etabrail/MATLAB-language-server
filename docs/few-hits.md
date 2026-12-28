# Reference searches with one to four hits

See the [cold search follow-up](cold-references.md) for first requests.

The [previous study](sparse-impact.md) found little improvement for
four hits among 512 files. Here we held the result size small and
increased the number of unrelated functions. Reusing the workspace
scan helped. Each request still verifies its candidates against the current
path and resolution state.

See [3,184 pilot samples](few-hit-trials.csv) and the
[final paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_few_hits.md).
The latter includes live MATLAB, first requests, reproduction commands
and an additional 3,912 samples. The protocol remains at v56.

## Locate the cost

The baseline used server `9ba74df` with Serena `43480db8`. The
indexed harness supplied closed files and a fixed path map. Two
functions each called the same public target once. The driver
spaced them across the directory. With 60 repeated queries per size,
median client time stayed near 1 ms while the RPC grew.

| Trial | Other functions | Total ms | RPC ms | Client ms |
| --- | ---: | ---: | ---: | ---: |
| scale512 | 512 | 3.151 | 2.006 | 1.173 |
| scale2048 | 2,048 | 3.646 | 2.513 | 1.132 |
| scale8192 | 8,192 | 9.258 | 7.614 | 1.484 |

A separate 4,096-function run used four warmups and 150 searches.
Node sampled every 200 microseconds. The profile included process
startup. It recorded 216 self samples in `captureEntryState`, 127 in
`cachedFile`, 88 in `pinOrVerifyKey`, 80 in index lookup and 78 in
`needsDispatchScan`. Python spent 0.748 s in buffered reads and
0.119 s in Windows final-path lookup. We excluded profiler timings
from the comparisons.

## Reuse the file analysis

The first hypothesis was that rebuilding the map and pinning all
eligible files dominated a search with few hits. **Reuse** kept the
ordered maps only if every file had independent preparation. The
next trial, **Names**, also kept short candidate lists by terminal
name and copied the eligible set only when adding an open file.
The two changes in Names were measured together.

Each cell gives median / inclusive p95 RPC time in ms. RPC includes
transport and JSON. Each worker had its own server and client. We
rotated the first worker every round. Compare columns within a row.

| Trial | Functions / hits | Rounds | Base | Reuse | Names |
| --- | --- | ---: | ---: | ---: | ---: |
| single | 512 / 1 | 72 | 2.775 / 4.242 | 1.686 / 2.333 | 1.570 / 2.277 |
| reuse | 4,096 / 2 | 72 | 6.487 / 9.826 | 3.008 / 5.003 | 2.035 / 3.185 |
| double | 8,192 / 4 alternating | 54 | 17.768 / 21.903 | 3.896 / 5.766 | 2.725 / 4.208 |

Names beat Reuse in 64 of 72 RPC comparisons for two hits and 48 of
54 for alternating targets. These generated files were all simple
functions. One ineligible file could still prevent reuse everywhere.

## Keep path-dependent files current

To test this weakness we added functions that use `fileparts`,
`mfilename` and `clear`. These trigger path shadow checks. In
`mixed`, Names and Base had almost identical median RPC times.

**Refresh** reused independent analyses and prepared the remaining
keys again in their original positions. It copied maps when a search
needed to modify them. **Probes** also shared local shadow checks
by exact candidate path during one preparation pass. Each of the
32 path-sensitive files in the 4,096-function fixture checked the
same two names in the same folder. For each name, the code checks
ordinary and private locations with both .m and .p extensions.
That gives eight distinct candidate paths for 256 checks when all
are absent. The live resolver still uses each file's own context.

| Trial | Rounds | Base | Names | Refresh | Probes |
| --- | ---: | ---: | ---: | ---: | ---: |
| solo | 60 | 10.522 / 14.352 | 2.230 / 3.586 | 2.202 / 3.559 | |
| mixed | 60 | 30.774 / 35.992 | 30.650 / 36.268 | 18.876 / 21.356 | |
| rotate | 48 | 14.654 / 20.992 | 12.753 / 18.803 | 9.023 / 13.963 | |
| probes | 54 | 43.006 / 60.084 | | 29.714 / 38.765 | 5.526 / 9.118 |
| pathCalls | 48 | 20.714 / 26.063 | | 14.453 / 18.356 | 4.820 / 6.500 |

Solo used 4,096 plain functions and one hit. Mixed and probes used
4,096 functions and three hits. Rotate and pathCalls alternated
two targets with two hits each among 2,048 functions. Probes beat
Refresh in all 102 RPC comparisons. We retained Probes.

## Rejected trials

- **Exact** used an admitted path's resolved key for the identical
  submitted path in Serena. With Probes fixed, median client time
  fell from 1.998 to 1.549 ms in `client`. With launch order reversed
  it rose from 1.290 to 1.682 ms in `reverse`. Exact won 215 of
  480 client comparisons. We left client path handling unchanged.
- **Settled** skipped repeated open-file status reconciliation in
  `WorkspaceIndexer` when the content revision, workspace epoch and
  mutation epoch matched the previous settled check. The live
  `settled` trial gave 2.356 ms against 2.388 ms for Probes. It won
  82 of 160 RPC comparisons. We removed this broader change.

In the live `productionPilot` trial the retained server reduced total
median / p95 from 7.259 / 9.547 to 4.606 / 6.121 ms. It won 156 of
160 paired rounds. The final study uses separate sessions.

## Conditions for reuse

- One navigation session retains its last ordered workspace for
  public function references. The index revision and every eligible
  key must match in order. Changes rebuild the scan. A new name
  still requires a pass over source texts. Even a warm lookup checks
  the key sequence, so the algorithm still has a linear component.
- The cache holds at most eight name lists of at most 64 candidate
  files each. Large matches use the current scan. This trades one
  retained workspace map and key list for fewer temporary objects.
  A new scan replaces the previous one.
- Dynamic dispatch has a separate scan. Ambiguous imports stay in
  consideration. Path-sensitive files, class-dependent files and
  failed entries receive fresh checks. Each request resolves the
  actual target and rechecks the snapshot before returning.
- The added session test swaps equal-size eligibility sets, edits
  an unrelated function into a caller and replaces a direct call
  with an unresolved dynamic call. The path-change test also checks
  that a former match can become unverified.

## Retained heap

We measured [16 heap samples](few-hit-heap.csv) outside the speed
trials. Each row below summarizes four fresh process pairs.
The last column is the median of the four paired differences.

| Functions | Base median, MiB | Probes median, MiB | Added KiB |
| ---: | ---: | ---: | ---: |
| 2,048 | 40.079 | 40.158 | 90.7 |
| 8,192 | 91.517 | 91.824 | 316.2 |

Use the indexed sweep, the base client for both servers, eight
warmups and nine measured rounds. Reverse the launch order on
even runs. Start each Node process with `--expose-gc`. In a copy
of `tests/helpers/navigationStdioHarness.ts`, insert this snippet
before incrementing the reference request count. Capture the value
once on entry to request 17. Point the driver at the instrumented
harness in each server tree.

```ts
if (stats.rpcCounts[method] === 16) {
    global.gc!()
    const bytes = process.memoryUsage().heapUsed
    fs.appendFileSync(options.statsPath + '.heap', String(bytes))
}
```

These measurements include the harness and the loaded workspace.
They estimate retained V8 heap for this workload. Peak allocation
and total process memory remain unmeasured.

## Verification

The production build, TypeScript check, ESLint and 1,447 server
tests passed. Both production builds emitted seven webpack
dependency warnings.

## Reproduce the pilots

Use the paired study's driver and host setup. The CSV gives the
arguments for each row. The first three trials use only Base.
Use one `--pair LABEL CLIENT SERVER` group per variant in table order.
Use the original Serena client for the indexed server comparisons.
All single-target and alternating server pilots use `--spread`.
For `double`, `rotate` and `pathCalls`, add `--alternate`. For
`mixed`, `probes`, `rotate` and `pathCalls`, add `--mixed`.

For Reuse, keep a prepared map only when every eligible entry is
present and each analysis matches the independent per-parse cache.
Use the base eligibility and candidate loops. For Names, add the
copy-on-write eligibility change and the bounded name lists.
For Refresh, use the final server with the baseline local shadow
loop. Probes is the final implementation. The Exact trials use
`--files 2048 --sweep --warmups 8 --rounds 240`. The two live pilots
use the same workload with 160 rounds and `--matlab` plus
`--interleave-live`. The client study specifies the MATLAB path.
