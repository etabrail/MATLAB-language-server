# Symbol queries after an unsaved MATLAB edit

Closing a buffer discards the open version. The next workspace query
needs the declarations from disk. Two costs stood out in the
[earlier file visits](file-visits.md). MATLAB parsed a file it had
already indexed. A change in declaration count also rebuilt the
workspace catalog.

In a 4,096-file workspace, the median time for the edited visit
fell from **71.821 to 29.496 ms** across 80 paired rounds. The
discard step fell from 31.122 to 3.144 ms. The median unchanged
visit rose by 0.033 ms.

This study starts from `f926567`. The [Serena comparison](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_discard.md)
covers both launch orders, the commands and individual timings for
the production bundles. The measurements below explain the choices.
All times are milliseconds. A pair of numbers gives median / inclusive p95.

## Can the server reuse the disk parse on discard?

We opened an indexed function, added a nested function, queried the
parent and child, closed the buffer and queried the parent again.
With 64 files in eight packages, the initial 24 rounds took
19.581 / 30.770 to open, edit and query. Discard and query took
17.507 / 30.312. An unchanged close and query took 1.634 / 4.726.

The `disk` pilot kept the raw parse and source from before the first
open commit. In 24 paired rounds, discard fell from 19.350 / 26.460
to 2.286 / 2.954. All 24 rounds improved. Open and edit still took
21.920 at the median against 21.539. The new declaration needs a parse.

We repeated the trial with 4,096 packages. The `map` worker also
replaced the changed file's records and assigned all response IDs
in a new map. All three workers shared the same fixture tree.
We summed each visit's two intervals before taking the median.

| 20 rounds | Baseline | Disk reuse | Disk reuse and ID map |
| --- | ---: | ---: | ---: |
| Open, edit and query | 29.653 | 30.764 | 22.914 |
| Discard and query | 25.503 | 9.768 | 2.789 |
| Edited visit | 54.958 | 42.239 | 26.450 |
| Unchanged visit | 5.686 | 5.641 | 7.504 |

The map helped every edited visit. It lost 18 of 20 unchanged
visits. A map for every record still did work for the entire workspace.

## Which records need an ID?

The server orders declarations by URI and position. An insertion
moves every subsequent ID. Changing the IDs on shared records would
also change earlier snapshots. We tried three implementations.

1. **Map.** Store each record's position as a string in a separate
   map per catalog. This preserves earlier snapshots. The map increased
   the median cost of a same-size update from 0.120 to 0.261.
2. **Binary search (`rank`).** Store each declaration's offset in its
   file. Find the first record of the file by URI for each requested ID.
   This cut the cost of an exact lookup after an update in the
   [client pilot](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-discard-lookups.csv).
   The full catalog took longer. A preliminary 100-round probe with
   one declaration per package took 1.898 against 0.457 at the median.
3. **Use consecutive records (`new`).** Track the next expected index
   within one query. Use it if it points to the requested record.
   Otherwise use the binary search. The same preliminary probe took
   0.486. We repeated the comparison with nested functions and both
   process orders.

### Server measurements

[The benchmark](../tests/helpers/benchmarkCatalog.cjs) indexes 4,096
functions. Each round commits a fixture for the same file before the
timers start. `same` keeps one function. `resize` alternates adding
and removing one nested function. We time catalog retrieval including
the update, an exact depth-one query and an all-symbol query separately.
The latter reads the updated snapshot. The probe excludes MATLAB,
transport, serialization and client work.

| Trial | Update | Exact | All |
| --- | ---: | ---: | ---: |
| Same, base | 0.120 / 0.250 | 0.064 / 0.175 | 0.751 / 3.196 |
| Same, map | 0.261 / 0.905 | 0.052 / 0.203 | 0.869 / 1.712 |
| Same, rank | 0.138 / 0.350 | 0.082 / 0.254 | 2.246 / 4.221 |
| Same, new | 0.105 / 0.300 | 0.046 / 0.159 | 0.786 / 4.278 |
| Resize, base | 3.460 / 4.889 | 0.110 / 0.316 | 0.621 / 3.250 |
| Resize, map | 0.266 / 0.814 | 0.075 / 0.207 | 0.697 / 1.730 |
| Resize, rank | 0.142 / 0.319 | 0.116 / 0.290 | 2.217 / 4.310 |
| Resize, new | 0.102 / 0.242 | 0.068 / 0.148 | 0.708 / 3.822 |

The final median update after a count change fell 97.1%. The median
for reading all symbols rose 0.087 in that workload. Its p95 rose
0.572. We kept the change for the larger reduction in update cost.
An all-symbol request on a warm catalog gets no demonstrated speedup.

The [1,600 samples](catalog-update-trials.csv) cover two launches
per build and 100 measured rounds per workload and launch. We dropped
20 warmups per workload. The first pass ran base, map, rank and new
in sequence. The second reversed them. These are separate processes.
The map and rank variants were experiments. To repeat the baseline
and final tests, run the helper from this checkout with dependencies
installed in both checkouts.

```powershell
node tests/helpers/benchmarkCatalog.cjs $base
node tests/helpers/benchmarkCatalog.cjs .
node tests/helpers/benchmarkCatalog.cjs .
node tests/helpers/benchmarkCatalog.cjs $base
```

## Scope and cost

[Indexer](../src/indexing/Indexer.ts) captures a reusable raw parse
when the file opens. The final implementation uses the existing
parse-context check. It keeps at most one earlier source and raw
parse per open entry. A large edited buffer can therefore retain
more memory. The heap probe below measures this cost.

The disk request takes the saved parse out of the weak map before
reading the file. It checks the normalized text, parsed URI, MATLAB
session and analysis limit. It commits the current disk revision
through the existing generation token. A changed file on disk can
still supply a different result. An unchanged visit or a save can
also reuse the current parse.

[MatlabSymbolCatalog](../src/indexing/MatlabSymbolCatalog.ts) replaces
the whole contiguous span of one independent file. It copies the array
of references and shares unaffected records. Class links use object
identity. Changes to class folders, multiple files, eligibility or
diagnostics still use the full build. A missing or empty span also
uses the full build. The array copy and the search through eligible
records remain linear. The wire protocol stays at 56.

## Heap cost of keeping the disk parse

[The heap probe](../tests/helpers/benchmarkDiscardHeap.cjs) asks
MATLAB for disk and edited parses. It gives the indexer an independent
JSON copy on each parser request. It indexes every file from disk,
opens all files with an added nested function, then closes them all.
The tables give the increase in Node heap bytes relative to the
start of each measured batch. Each reading follows two forced
collections. We warmed up on eight files first.

| Build in run order | Open, 256 small files | Closed | Open, 32 large files | Closed |
| --- | ---: | ---: | ---: | ---: |
| Base | 5,299,728 | 3,028,880 | 45,808,376 | 45,762,080 |
| New | 6,221,592 | 3,028,912 | 66,141,224 | 45,771,144 |
| New | 6,232,504 | 3,029,072 | 66,141,088 | 45,771,008 |
| Base | 5,760,544 | 3,037,088 | 45,817,720 | 45,771,424 |

The large functions contain 500 extra assignments. Their open heap
cost rose by about **620 KiB per file** in both orders. The small-file
difference ranged from 1.8 to 3.5 KiB per file. The difference after
close was under 10 KiB per batch. Each visit made two parser calls
instead of three. These are heap measurements with replayed results.
They exclude MATLAB memory, transport and editor buffers.
Files that share parse objects across incremental edits may retain less.

```powershell
node --expose-gc tests/helpers/benchmarkDiscardHeap.cjs $base
node --expose-gc tests/helpers/benchmarkDiscardHeap.cjs .
```

## Checks

Run `npm test`, `npm run lint` and `npm run package`. The TypeScript
check, source lint and 1,465 tests passed. Webpack reported seven
warnings on both production builds. The new tests cover multiple
unsaved versions, a line-ending change, external writes, a new
session and a changed analysis limit. They also compare successive
catalogs with full builds across file growth and shrinkage, including
prior snapshots, physical order and logical class members.
