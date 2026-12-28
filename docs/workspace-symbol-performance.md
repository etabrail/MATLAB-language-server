# Workspace symbol query performance

See the [follow-up on queries after a file change](workspace-symbol-rebuilds.md).

See [MATLAB startup, parsing and the first workspace index](matlab-startup-and-indexing.md) for measurements from a fresh process.

On a 512-file workspace, the median time for a second exact lookup fell from
14.162 ms to 1.594 ms. The query used a different package name each time.
The largest saving came from reusing the declarations across selectors.

## Workload

The baseline used this repository at `b646007` and Serena at `13b5b47e`.
The test ran on Windows with an Intel Core Ultra 9 285H, Node 26.15.1 and
Python 3.13.18. Each package contained a copy of the existing `callee.m`
fixture. The stdio harness supplied its parsed declarations to the real
index and workspace symbol provider.

Each round recommitted one file with the same declarations. The timer
started after that commit. Serena requested an exact qualified name, then
another name, then all symbols. Each time includes transport, the server
query and client admission. The test excludes startup, MATLAB parsing and
body reads. It measures indexed queries through `matlab/querySymbols`.
The standard LSP endpoint shares the catalog but has separate matching logic.

## Trials

The rows show median milliseconds for 512 files. Each trial includes the
changes from the previous row. The benchmark rotated the four variants
through all start positions. It discarded four warm-ups and measured 32 rounds
per variant. The full results matched across all variants in every round.

| Variant | After one recommit | Warm exact | All symbols |
| --- | ---: | ---: | ---: |
| Baseline | 15.924 | 14.162 | 238.481 |
| Less URI work and one range check per range in Serena | 13.376 | 13.271 | 285.072 |
| Reuse the workspace catalog and resolved client paths | 13.968 | 1.627 | 152.377 |
| Also reuse the canonical URI and key per parse | 10.287 | 1.594 | 127.881 |

1. **Reduce URI conversions.** A committed source already checks file identity.
   Use that result and compute a class directory only for a class folder.
   This helped the large rebuild. Alone it left most warm lookup work in place.
   On 32 files the first lookup rose from 2.415 to 2.571 ms.
2. **Reuse the catalog.** A provider can use one catalog for both workspace
   endpoints. A hit requires the same content revision, eligible keys, failed
   files and skipped files. The selector, view and coverage limitations still
   apply to each request. File, directory and tracked reads build their own
   catalogs. The warm lookup improved in all 32 large rounds. A new parse
   still forced a full rebuild.
3. **Reuse immutable file identity.** Store the canonical key and URI in a
   weak map keyed by the parse. Read the current lifecycle and source evidence
   when building each record. The large rebuild beat trial 2 in 28 of 32 rounds.
   The extra change had little effect on a warm hit. The two trials used the
   same client, so variation in client time also affects the all-symbol result.

## Latency and memory

Each latency cell gives the median and the inclusive 95th percentile in ms.

| Files | Query | Baseline | Final |
| ---: | --- | ---: | ---: |
| 32 | After one recommit | 2.415 / 3.941 | 2.008 / 2.996 |
| 32 | Warm exact | 2.113 / 2.914 | 1.259 / 1.755 |
| 32 | All symbols | 12.279 / 13.651 | 6.488 / 8.557 |
| 512 | After one recommit | 15.924 / 20.746 | 10.287 / 15.457 |
| 512 | Warm exact | 14.162 / 20.302 | 1.594 / 2.324 |
| 512 | All symbols | 238.481 / 362.775 | 127.881 / 197.015 |

A separate run sampled Node's `heapUsed` after forced garbage collection.
After ten exact queries the final process retained about 0.71 MiB more than
baseline for 512 files and 2.63 MiB more for 2,048 files. After ten additional
recommits and queries the differences were 0.84 and 2.88 MiB. These are
single process comparisons. Memory depends on the number of declarations.
The provider retains one full catalog until it replaces it or the provider
is released. Matching still scans the catalog.

## Reproduction

Use the paired Serena checkout with its Python environment and this server's
installed dependencies. Run the following from the server root.

```powershell
..\serena\.venv\Scripts\python.exe ..\serena\scripts\benchmark_matlab_symbols.py --server . --rounds 32
npm.cmd test
npm.cmd run lint
```

See the [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_symbol_performance.md)
for client costs, the comparison method and individual samples.
