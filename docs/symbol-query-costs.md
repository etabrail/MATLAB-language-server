# MATLAB symbol lookup and catalog costs

On a running MATLAB session with 1,024 functions across eight packages,
the updated pair returned a qualified suffix in **2.767 ms** at the
median. The previous pair took 3.353 ms. The updated pair won 22 of
24 rounds. Most of the savings on a full catalog came from Serena's
file admission step. See the [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_symbol_admission.md)
for the live driver, file layouts and client trials.

See the [follow-up on single-file edits](symbol-edits.md) for the 4,096-package comparison.

## Hypotheses

The [previous comparison](workspace-symbol-rebuilds.md) reused
declarations across file changes. A qualified selector still joined
each candidate's components into a string. A suffix search could build
one string for every possible starting component. A full workspace
catalog also grouped every record by file even when the caller never
requested a file.

We used server `2520e30` and Serena `59b643a3` as the baseline.
The host ran Windows 11 Pro on an Intel Core Ultra 9 285H with Node
26.15.1, Python 3.13.18 and MATLAB R2026b. The [trial CSV](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-symbol-admission.csv)
records elapsed ms and execution order.

1. **Compare components from the right.** Exact and suffix matches
   can reject the first different component without creating slices
   and joined strings. Consume a whole component before checking its
   separator. This keeps `get.Prop` as one MATLAB method name.
   Substring queries retain their existing matching rules.
   In the `pilot` trial at 512 nested packages, the first lookup
   after a change fell from 4.564 to 4.056 ms and improved in 10/12
   rounds. The next lookup fell from 2.084 to 1.694 ms with nine
   wins. Full catalogs rose from 93.983 to 97.140 ms. They do not
   use this matcher.
2. **Defer grouping by file.** Build the file map on the first
   file-scoped lookup. Reuse it for subsequent test impact seeds.
   When traversal adds no children, emit the roots in their existing
   catalog order. Keep the ordering pass when expansion adds records.
   In the `roots` trial these changes plus the matcher with an unchanged
   client reduced the warm median from 2.456 to 2.046 ms on 1,024
   packages. The first query fell from 6.830 to 6.370 ms but won
   only 7/12 pairs. This trial measured the changes together.
3. **Add a second name index.** The `eager` prototype grouped
   records by qualified name during catalog construction. For
   unqualified records it used the first name segment. It narrowed
   exact lookups without local segments and kept the normal matcher
   on candidates. At 1,024 nested packages it reduced the warm median
   from 2.110 to 1.631 ms in the 15-round `alternatives` pilot.
   The first lookup p95 rose from 8.180 to 9.073 ms.

## Rebuild and lookup costs

We isolated the server by using the same updated client in all three
workers. The `lookups` run committed one new parse per round and queried
that function and the next one. We omitted the full catalog request
and decoder replay. The table shows median / inclusive p95 in ms over
60 rounds per size. Each function had its own nested package.

| Packages | Server | First after change | Warm exact |
| ---: | --- | ---: | ---: |
| 1,024 | Original | 3.680 / 4.397 | 1.462 / 2.156 |
| | Matcher and deferred grouping | 3.496 / 4.907 | 1.357 / 1.825 |
| | Also index names | 3.129 / 4.347 | 1.144 / 1.724 |
| 4,096 | Original | 10.409 / 20.739 | 3.123 / 7.039 |
| | Matcher and deferred grouping | 13.063 / 18.167 | 3.638 / 6.240 |
| | Also index names | 14.875 / 19.993 | 3.442 / 5.301 |

At 4,096 packages the extra index cost 1.812 ms on the first
lookup and saved 0.196 ms on the second. The median of the two
times added within each round rose from 17.117 to 18.502 ms.
We dropped the extra index. This run also showed a regression
against the original server, so we repeated the comparison.

### Does a second sort pay for itself?

We ran three more sets of 90 rounds at 4,096 nested packages. We
rotated process launch order between sets and request order within
each set. The `once` variant iterated the eligible keys directly
and sorted only the finished records. The updated server retained
both sorts. Each column shows median first / warm lookup time in ms.

| Trial | Original | Updated | One sort |
| --- | ---: | ---: | ---: |
| `order` | 11.040 / 4.121 | 8.956 / 3.050 | 8.791 / 2.857 |
| `repeat` | 10.470 / 4.020 | 8.451 / 2.748 | 9.707 / 3.698 |
| `rotate` | 8.112 / 3.171 | 9.464 / 3.349 | 8.098 / 2.724 |
| All 270 rounds | 10.515 / 3.939 | 9.080 / 3.076 | 8.890 / 3.090 |

Removing the first sort saved 0.190 ms in the pooled median after a
change. Its direction varied across sessions. We kept the deterministic
key order. The updated server beat the original in 209/270 first lookups
and 196/270 warm lookups. The first worker launched had the highest first-query
median in each set. The `rotate` run reversed the apparent advantage.
The 270 pairs share just three sets of worker processes. These results
do not establish a consistent improvement after edits.

## Checks with full catalogs

The `factor` trial restored the full query and catalog replay after
both lookups. On 1,024 nested packages, changing only the server cut
the first median from 6.711 to 6.189 ms and improved 20/24 pairs.
The warm exact median fell from 2.236 to 1.910 ms with 22 wins.
The full catalog median rose from 187.217 to 189.338 ms. Updating
both repositories brought it down to 171.355 ms.

In the `scale` run with both repositories updated, the first lookup
on 4,096 simple packages rose from 19.836 to 19.924 ms and improved
in 3/12 pairs. The full catalog fell from 666.531 to 610.881 ms.
In live MATLAB with 1,024 functions across eight packages, the full
catalog fell from 164.409 to 84.498 ms and improved in 24/24 pairs.
The live sessions used a populated index throughout.

## Reproduction and checks

Run the commands in the paired study from Serena. Each harness
worker runs the real provider and index with parsed fixtures over
stdio. Four warmups precede the reported rounds. The driver checks
complete results across workers outside the timers. Each clock
starts after committing the fixture to the index. Timings include
the request, exchange, decoding and project admission.

To repeat the lookup-only comparison, copy the three Serena scripts
`compare_matlab_symbols.py`, `benchmark_matlab_symbols.py` and
`compare_matlab_references.py` into a temporary directory. Set
`METRICS = ("reindexed", "warm")` in the comparison script. Return
`results` in `SymbolBenchmark.run_round` immediately after the two
lookups. Use the same updated client with every server. For the
one-sort trial, replace the sorted key loop in `MatlabSymbolCatalog.build`
with `for (const key of input.eligibleKeys)`. Keep the final record sort.
Run the following command with paths to those checkouts. Move the last
pair to the front for each subsequent launch order.

```powershell
python "$temporary/compare_matlab_symbols.py" --pair original . $oldServer --pair base . $newServer --pair once . $oneSort --files 4096 --layout nested --rounds 90 --output order.csv
```

The initial harness setup stopped before timing because a fresh
checkout lacked `out/index.js`. Build each server with
`npm.cmd run package` before measuring. Both builds emitted seven
dependency warnings. The TypeScript check, changed-file lint and
1,450 server tests passed. The new checks exercise suffixes on
dotted accessors and partial package names. The live bundle probe
resolved `bundleProbe.m` with protocol 56.
