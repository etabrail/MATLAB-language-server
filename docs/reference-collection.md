# MATLAB reference collection and lookup groups

See the [follow-up on sparse references and test impact](sparse-impact.md).

The server returned 5,120 sites in a median **17.677 ms** over stdio
in the 48-round comparison. The control took **20.039 ms**. The
updated server won 35 of 48 rounds on RPC time and 29 on total time.
We kept the client fixed for all [414 measurements](reference-collection-trials.csv).

The [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_reference_blocks.md)
covers the client changes, production builds and MATLAB R2026b.
Both sides still use the [negotiated v56 response](reference-runs.md).

## Where does the server spend time?

We sampled the indexed navigation harness with Node's CPU profiler
at 200 microsecond intervals. The session included startup, four
warmups and 16 requests for 80 callers with 64 calls each.
`ReferenceOccurrenceCollector.record` had 105 samples. Garbage
collection had 91 across the process. We used these counts to select
experiments. We turned profiling off for all latency comparisons.

### Can ordered sites skip the duplicate index?

The collector must preserve the order of first discovery. Later
evidence can change a site's role. Each declaration takes precedence
over references at the same location.

The `ordered` build appends to a list while ranges increase strictly
within each canonical file. A repeated or earlier range switches the
whole scan to a map in discovery order. That switch costs a pass over
the prefix. It lets later evidence replace any earlier entry. URI
aliases share the ordering check. The collector still creates stable
keys for all projections.

### Can both passes share lookup boundaries?

The server previously compared adjacent candidates during prefetch
and again during verification. The `grouped` build records the first
index of each adjacent group during prefetch. It resolves one lookup
per group. The file, scope, target, direct-match flag and ordered
expression list must agree. It still evaluates ambiguity, roles and
diagnostics for each site.

## Compare the changes independently

Each cell shows median / inclusive p95 RPC time in milliseconds.
A dash means the trial omitted the variant. `batch` combines both
changes. RPC includes transport and JSON decoding in the client.

| Trial | Callers x sites | Rounds | Base | Ordered | Grouped | Batch |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| collector | 80 x 64 | 36 | 22.112 / 31.171 | 21.677 / 28.910 | - | 17.702 / 22.759 |
| widepilot | 256 x 1 | 24 | 17.409 / 23.196 | 15.082 / 21.536 | - | 13.874 / 20.239 |
| split | 80 x 64 | 48 | 20.039 / 26.195 | - | 18.861 / 26.577 | 17.677 / 25.192 |
| densepilot | 96 x 96 | 30 | 27.961 / 33.606 | - | 27.984 / 34.226 | 25.825 / 32.708 |

1. Ordered alone won 20 of 36 RPC comparisons against Base in
   `collector`. Its total median changed by only 0.070 ms.
2. Batch beat Ordered on RPC time in 26 of 36 rounds. To check
   whether the collector still helped, we ran Grouped alone.
3. Grouped tied Base on total wins in `split`. Its median RPC rose
   by 0.023 ms in `densepilot`. Batch beat Grouped on RPC time in
   29 of 48 and 23 of 30 rounds respectively. We kept both changes.

Batch had a lower total median than Base in all four trials.
Grouped had the lowest total p95 in `split` at 53.721 ms, against
65.179 ms for Batch. We cannot attribute the full difference to
server code. Their RPC p95 values differed by only 1.385 ms in
the other direction. Compare variants within each trial.

## Repeat the measurements

Use the environment and timing rules in the paired study. Create
sibling server trees with the same Node dependencies. Use
`2cf0764` for Base. For Ordered, take only
`src/indexing/ReferenceOccurrences.ts` from this revision. For
Grouped, take only `src/indexing/WorkspaceReferenceScan.ts`.
Use this revision for Batch. Run from Serena with its Python
environment. The pilots used the driver and client at `3d896788`.

```powershell
$f = 'scripts/compare_matlab_references.py'
$c = '../base-serena'
$b = '../base-MATLAB-language-server'
$m = '../MATLAB-language-server'
$first = @('--pair','base',$c,$b,'--pair','ordered',$c,'../ordered','--pair','batch',$c,$m)
$second = @('--pair','batch',$c,$m,'--pair','grouped',$c,'../grouped','--pair','base',$c,$b)
$big = @('--files',80,'--callers',80,'--sites',64,'--vary-columns')
python $f @first @big --rounds 36 --output collector.csv
python $f @first --files 256 --callers 256 --rounds 24 --output widepilot.csv
python $f @second @big --rounds 48 --output split.csv
python $f @second --files 96 --callers 96 --sites 96 --vary-columns --rounds 30 --output densepilot.csv
```

The server suite passed 1,445 tests. The added test interleaves
files, revisits earlier ranges and upgrades roles. Existing tests
cover case aliases, private shadows, ambiguity and path changes.
TypeScript, ESLint and the production build passed. Webpack reported
the same seven dependency warnings in both builds.
