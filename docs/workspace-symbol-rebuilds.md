# Workspace symbol queries after a file change

See [symbol lookup and catalog costs](symbol-query-costs.md) for follow-up trials on qualified names and file grouping.

See [MATLAB reference scans](reference-scan-performance.md) for searches across callers.

A qualified lookup after one file changed took **4.53 ms** on 512
packages. The previous pair took 10.90 ms. The new pair won all 32
rounds. This measures the first query after the index commits a new
parse. It excludes parsing, startup and the commit itself.

## Experiment

The [previous study](workspace-symbol-performance.md) reused a whole
catalog until the index changed. A single new parse still repeated
file ownership checks, path parsing and declaration traversal for the
entire workspace. We tested which work could follow the lifetime of a
parse instead of the lifetime of the catalog.

The control used server `4f90181` and Serena `1711462f`. We used
Windows, an Intel Core Ultra 9 285H, Node 26.15.1 and CPython 3.13.18.
Serena sent requests over stdio to the TypeScript harness. Each package
held one copy of the existing function fixture. The harness used the
real index and provider. It supplied parsed code directly.

Each round committed one fixture again. Serena looked up that function,
then looked up a different function in the same catalog. Finally it
requested all symbols. We rotated the first pair each round. We discarded
four warmups. We compared complete client results outside the timers,
including revisions, IDs, ranges, file order and coverage.

## Trials

Times are medians in ms for the first lookup and the second lookup.
The [pilot CSV](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-symbol-trials.csv)
names each variant as `server:client`. These exploratory runs varied
the client too. The independent comparison below separates the effects.

| Trial | Server | First | Second | Decision |
| --- | --- | ---: | ---: | --- |
| 12 rounds | base | 12.219 | 2.037 | Control |
| | uri | 8.502 | 1.749 | Accept equal URI strings immediately. Compare canonical keys for aliases. |
| | path | 4.961 | 1.791 | Also reuse the package and class context of the parse. |
| | exact | 5.215 | 1.550 | Comparing dot components in place gave mixed results. Keep the existing matcher. |
| 16 rounds | path | 3.746 | 1.184 | Repeat the context trial. |
| | physical | 3.348 | 1.361 | Reusing the physical tree still required a qualification pass. |
| | flat | 2.814 | 1.207 | Keep the visited declarations with their qualified paths and local parent positions. |
| | exact | 3.368 | 1.120 | No clear reason to change matching. |

The flat representation beat path reuse in 14 of 16 first lookups.
It stores declarations in a weak map keyed by the parsed code object.
A new parse gets new declarations. Class aggregates can share methods
across files. The server builds those declarations again. Each catalog
checks the current revision and eligibility. It assigns IDs, links parents,
resolves prototypes and computes diagnostics again. A test removes an
earlier file and checks that a nested function still belongs to its parent.

## Which repository helped?

This comparison rotated all four combinations for 24 measured rounds
on 512 packages. Values are median ms. The last column includes client
file admission.

| Server | Serena | After change | Warm exact | All symbols |
| --- | --- | ---: | ---: | ---: |
| Previous | Previous | 10.799 | 1.943 | 137.424 |
| New | Previous | 4.808 | 1.944 | 139.242 |
| Previous | New | 10.857 | 1.787 | 72.060 |
| New | New | 4.845 | 1.905 | 76.636 |

The server reduced the cost of rebuilding the catalog. Serena reduced
the cost of returning every file. The server alone did not improve the
full response. The second exact query showed little change here.

## Confirmation

Each cell gives median / inclusive p95 in ms. Wins count lower times for
the new pair. The nested layout adds two package levels below directories
with spaces and a non-ASCII character.

| Layout | Query | Previous | New | Wins |
| --- | --- | ---: | ---: | ---: |
| 8 files | After change | 1.307 / 2.094 | 1.145 / 1.825 | 21/32 |
| 32 files | After change | 1.802 / 3.037 | 1.343 / 2.288 | 23/32 |
| 512 files | After change | 10.900 / 16.243 | 4.532 / 7.655 | 32/32 |
| 512 files | Warm exact | 2.007 / 3.804 | 1.699 / 3.181 | 23/32 |
| 512 nested | After change | 13.254 / 19.745 | 4.439 / 6.476 | 24/24 |

## Memory cost

The [heap samples](workspace-symbol-heap.csv) used four fresh Node
processes per build and size. We reversed build order each round.
The table subtracts the previous median from the new median. These
values measure retained JavaScript heap. They exclude native memory.

| Files | After setup | After first lookup | After 20 more changes |
| ---: | ---: | ---: | ---: |
| 512 | +0.042 MiB | +0.347 MiB | +0.277 MiB |
| 2048 | +0.018 MiB | +1.204 MiB | +1.140 MiB |

For this probe we ran the harness with `node --expose-gc --import tsx`.
A temporary harness command called `global.gc()` then returned
`process.memoryUsage().heapUsed`. We sampled after initialization,
after the first exact query and after 20 more file commits and exact
queries. The client was constant. The CSV also includes first-query
latency and the median of the 20 lookups. Other tests ran during this
probe. Use the isolated confirmation for latency. Memory cost depends
on declaration count and nesting.

## Reproduce

Build both server checkouts with `npm.cmd run package`. Use the
[comparison commands and sample files](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_symbol_trials.md)
in the paired Serena checkout. Run `npm.cmd test`, `npm.cmd run lint`
and `node build/checkBundle.cjs --live` here.

The first pilot omitted the server TypeScript configuration. The provider
read its services before constructor assignment. We discarded that run
and used each checkout's configuration for the measurements. Two Serena
source-harness tests exposed the same failure outside the server root.
The provider now constructs its catalog inside the constructor. This
setup step precedes all measured requests. After this fix we ran 16
more pairs on 512 files. Median time after one change fell from 11.000
to 4.680 ms with 15 wins. All 16 full responses improved.
