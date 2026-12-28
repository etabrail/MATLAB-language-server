# Local MATLAB startup, parsing and initial indexing

The [cold index follow-up](matlab-cold-workspace-indexing.md) repeats the 1.2% comparison and measures each batch.

The primary measure was the time from construction of Serena's MATLAB
adapter to a complete workspace symbol result. Readiness alone excludes
most of the first index. The control used server `f77c60d` and the adapter
behaviour of Serena `d128927a`. The machine ran MATLAB R2026b, Windows,
Node 26.15.1 and Python 3.13.18 on an Intel Core Ultra 9 285H.

## Live results

Each row gives median times in ms. Wins count matched runs with a lower
time. Each round used one folder of 200 UTF-8 functions with CRLF endings.
Each server had a new cache directory for that round. The second launch
reused the saved results. The order of servers reversed after each round.

| Interval | Baseline | Final | Change | Wins |
| --- | ---: | ---: | ---: | ---: |
| Launch to connection file | 11168 | 8204.5 | -26.5% | 8/8 |
| Connection file to ready | 3096 | 114.5 | -96.3% | 8/8 |
| Start to ready | 14628.5 | 8671 | -40.7% | 8/8 |
| MATLAB file calls, empty | 5017.5 | 5077 | +1.2% | 1/4 |
| Cache lookup, empty | 217.5 | 4 | -98.2% | 4/4 |
| Index, empty | 5273.5 | 5154 | -2.3% | 2/4 |
| Cache lookup, saved | 203 | 12 | -94.1% | 4/4 |
| Index, saved | 221.5 | 28 | -87.4% | 4/4 |
| First complete result, empty | 19575.5 | 14210 | -27.4% | 4/4 |
| First complete result, saved | 15057.5 | 7884.5 | -47.6% | 4/4 |

All eight control launches retried attachment. All eight final launches
attached on the first attempt. Empty-cache indexing improved in just two
pairs. The time spent in MATLAB calls increased 1.2% at the median.
The startup and saved-index gains were consistent across pairs.

Both servers returned all 200 functions. Empty caches required eight calls
of 25 files. Saved caches required zero parser calls. The index timer
includes file discovery, reuse checks and result storage. The MATLAB timer
includes transport. The intervals can overlap. The host retained its OS
caches. Four pairs per cache state show variation on one host.

## Startup trials

The first attach attempt took about three seconds to time out. The retry
then took about 80 ms. The following tests separated transport setup from
MATLAB initialization.

| Hypothesis | Trial and observation | Decision |
| --- | --- | --- |
| The connection file appears too early. | Publish after timer setup or from a timer callback. Delays of 0, 0.25, 1 and 2 seconds still led to a retry. | Keep the original publication point. |
| More time after connection setup helps. | A 400 ms delay after initialization still led to a retry. Starting a subscription before that delay avoided it. | Drop the sleep. |
| A successful subscription indicates a usable transport. | Await the acknowledgement, then unsubscribe. Both pilot launches and all eight launches in the first comparison attached without retry. | Use the acknowledgement for local sessions. |
| All desktop services contribute equally. | Two probes timed project event setup at 1352 and 1321 ms. Variable viewer setup took 37 and 46 ms. A pilot omitted both. | Keep the viewer. Let clients opt out of project events on local launch. |

Serena sets `MATLAB.projectNotifications` to `false`. The default remains
`true`. The option controls project open and close notifications. The
client still supplies workspace folders. The server still indexes them.

## File parser trials

The first call took 3031 ms for 100 small files. The [parser trials](matlab-parsing-trials.csv)
rotated four variants for 12 rounds after warmup in one MATLAB process.
The file variants returned identical entries after removing the varying
`codeData.timeToIndex` field. The first comparison of unmodified entries
failed on that field. The in-memory run measured a lower bound on work
that still calls the document parser.

| Variant | Median ms per 100 files | Decision |
| --- | ---: | --- |
| Original file handler | 871.62 | Control |
| Omit `dir` for unlimited analysis | 765.25 | Keep. Faster in 9 of 12 rounds. |
| Also omit `isfile` | 760.94 | Reject. The extra 4.31 ms saving would cost the missing-file diagnostic. |
| Parse preloaded text | 698.54 | Use only for comparison. It excludes the file read and decoding. |

The limited path keeps its early byte limit and its exact check after
newline normalization. The parser still runs sequentially in MATLAB.

A [second run](matlab-parsing-confirmation.csv) used the committed
benchmark with the original handler and the final implementation.
The final handler won 8 of 12 rounds. Its median fell from 1108.77 to
1062.30 ms (4.2%). All 100 document results also matched after removing
the timing field. The variation between runs limits the claim to a modest
saving in the isolated handler.

Run this command in the server root to repeat the file and document
measurements. It checks all returned documents. To include the old
handler, copy its file from `f77c60d` to a temporary `parseBase.m`, rename
the top function to `parseBase`, add that folder to the path and pass
`@parseBase` to the benchmark.

```matlab
addpath('matlab', 'tests/helpers')
times = benchmarkWorkspaceParsing();
```

## Index trials

**Batch size.** A pilot sent 200 files in groups of 25, 50 and 100, then
reversed the order. Total call times in ms were 4548/5438, 4927/5557 and
4040/5795 respectively. The last runs overlapped other pilot work. Some
temporary folders remained locked at shutdown. The results did not justify
a larger batch. Keep 25 and retain the existing cancellation points.
The live comparisons above ran one session at a time.

**Cache reads.** A path miss can go straight to MATLAB. For saved paths
the server reads the files concurrently within the current batch. It
commits results in discovery order. A replay used the cache fixture in
`WorkspaceIndexer.test.ts` with 2000 short functions, real files and a
stubbed MATLAB version response. Each pass created a fresh index and
required zero parsed files. After one warmup pair the order alternated
for 12 pairs. Median time fell from 289.73 to 95.26 ms. Every pair improved.

**Version lookup.** In the first live comparison the above changes still
increased the median saved index from 252.5 to 334.5 ms. The lookup timer
included an MVM request for the full MATLAB version. The final build
includes the same version in the connection file. Remote sessions still
query MATLAB. A different update of the same release invalidates cached
results. The table uses a new comparison with a fresh control
run in alternating order.

## Reproduce the live comparison

Build each server with `npm.cmd run package`. Keep the MATLAB folder with
its own build. From the Serena checkout run
`scripts/benchmark_matlab_startup.py` with both server scripts, the MATLAB
installation root, `--files 200` and `--rounds 4`. See
[the driver and raw measurements](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_startup_performance.md).
The control in the study carried only the extra `Workspace parse counts`
timers. An unmodified baseline also works. It omits those component times.
