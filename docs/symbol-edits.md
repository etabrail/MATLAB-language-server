# Exact workspace lookup after one file changes

At 4,096 nested packages the first lookup after an indexed open
buffer edit fell from **8.921 to 2.302 ms** at the median. The
updated server won 200/200 pairs. In live MATLAB sessions the wait
from `didChange` through the first result fell from **110.410 to
99.140 ms**. This interval includes parsing. The
[Serena report](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_symbol_edits.md)
gives reproduction commands, both launch orders, checks at smaller
sizes and full catalog results.

See the [live edit study](live-symbol-edits.md) for the cost of returning a fresh MATLAB parse.

## Why the previous comparison changed direction

The [previous study](symbol-query-costs.md) observed that the first
worker launched was often slower. We started two copies of `c04dcbb`
and alternated request order. At 4,096 packages their median first
lookups differed by 3.971 ms on the same parse and 4.461 ms on open
edits. This variation can outweigh a small change to the matcher.
The controls demonstrate a process difference. They do not explain
why a particular worker ran faster.

### Where the time went

We timed 80 rounds per build in separate instrumented workers.
Each round committed one closed parse, requested its exact qualified
name, then requested a neighbor. The table shows median / inclusive
p95 in ms. The first request rebuilt records for the entire eligible
set even when the declaration cache supplied the other 4,095 files.

| First lookup, server only | Baseline | Updated |
| --- | ---: | ---: |
| Provider | 5.898 / 11.284 | 0.584 / 0.859 |
| Get catalog, including build | 4.556 / 8.810 | 0.166 / 0.249 |
| Build records | 4.540 / 8.782 | 0.082 / 0.120 |
| Query catalog | 0.874 / 1.646 | 0.074 / 0.119 |
| Other provider work | 0.440 / 0.644 | 0.342 / 0.514 |

The neighbor needed no build. Its provider median was 1.187 ms before
and 0.457 ms after. These internal timings locate work. The paired
client results below measure the effect without probes.

To collect the [phase samples](symbol-edit-phases.csv), use the
Serena `--edits reparse` command with one worker and 80 rounds.
In `tests/helpers/querySymbolsHarness.ts`, use `performance.now()`
around `handleQuerySymbolsRequest` and around `WorkspaceSymbolCatalog.get`,
`MatlabSymbolCatalog.build` and `MatlabSymbolCatalog.query`. Reset the
build duration before each request. Record durations after replying.
Drop four warmup pairs. Subtract get and query from provider within
each request for the residual. Get includes build. The fixture scans
entries for workspace status and uses parsed input. It excludes MATLAB
and the client.

### Did garbage collection cause the slow provider calls?

We repeated the probe in four fresh processes, one at a time, in
baseline, updated, updated, baseline order. Each ran 100 measured
rounds. A Node `PerformanceObserver` collected `gc` entries. We
buffered request times and event start times and durations until
exit. The [event timeline](symbol-edit-gc.csv) uses ms relative
to the first measured call of each process.

The observer reported 35 collections across the two baseline runs
and 14 across the updated runs between the first and last measured
calls. None overlapped a measured provider interval. Baseline
provider medians still differed, at 6.974 and 8.187 ms. Updated
medians were 0.644 and 0.764 ms. The reported pauses do not account
for the provider variation here. Collections between requests could
still affect client or transport time.

## Trials and decisions

We used the same Serena client for all workers. We excluded four warmup
rounds per launch. The table gives median first lookup time in ms
including client work. Each row compares one reference with a candidate.
AB launches the reference first. BA launches the candidate first.
Only `incOpen` changes the source text in this table. The other runs
recommit a parse in the next package each round.

| Trial | Reference | Candidate | Candidate wins |
| --- | ---: | ---: | ---: |
| `linksAB` | 14.683 | 6.930 | 64/64 |
| `linksBA` | 5.973 | 7.751 | 19/64 |
| `incAB` | 10.742 | 2.925 | 80/80 |
| `incBA` | 6.534 | 3.399 | 80/80 |
| `incOpen` | 10.550 | 3.330 | 80/80 |
| `filterAB` | 3.182 | 2.087 | 90/100 |
| `filterBA` | 2.604 | 2.065 | 73/100 |

1. **Remove the global ID map.** The `links` variant used direct
   references to lexical children and logical members. It still rebuilt
   the catalog. The timing change reversed with launch order. We kept
   the links because they allow a file to move from temporary IDs to its
   final IDs without copying a workspace map.
2. **Replace one file.** The `inc` trials compared the baseline with
   `patch`, which adds single-file revision tracking and record replacement
   to `links`. Both launch orders improved. The open edit repeated the
   gain with new text and a new document version.
3. **Skip mismatched qualified names.** The `filter` trials compared
   `patch` with the final code. For exact queries without local segments
   we first compare the stored qualified string. Matching names and
   unqualified records still use the structured matcher. This preserves
   overload checks and private name paths. It avoids an extra name
   index on each rebuild.

The [paired observations](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-symbol-edits.csv)
include both controls, these pilots and fresh confirmation runs.

## Scope of reuse

`FileInfoIndex` keeps the last changed key and the revision before its
current run of changes. An open, change and commit for one file can
advance several revisions. The catalog can reuse an older snapshot
only if all intervening changes belong to that file and eligibility
and diagnostics still match.

The catalog builds that file, finds the old span by URI and copies
the sorted array of record references. It assigns the previous span's
IDs to the replacement. The earlier snapshot retains its own records.
The array copy, eligibility check and exact scan remain linear.

The full build still handles changes to multiple files, class folder
links, file membership, diagnostics and declaration counts. A missing
or empty span also takes the full path. Tests cover repeated nested
renames, ranges, child IDs, a shift in subsequent IDs, standard
workspace search and two edits between requests. The protocol stays
at version 56. TypeScript, targeted lint and 1,452 server tests passed.
