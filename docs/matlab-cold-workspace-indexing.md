# Cold workspace indexing and live MATLAB parsing

See the [large workspace study](large-workspace-indexing.md) for startup and grouped parsing trials.

Serena now sends up to 100 normalized source texts in one MATLAB call.
On the 200-file workspace the median initial index fell from 5265.5 to
3465.5 ms. All six pairs improved. The smallest saving was 1442 ms.
The median time spent in MATLAB calls fell from 5229.5 to 3420 ms.
On a second workload of 101 longer functions the index improved 25.4%,
but slower MATLAB startup increased time to the first result by 5.6%.

## What the 1.2% meant

The [initial study](matlab-startup-and-indexing.md) timed the full set
of MVM calls. That interval includes scheduling, conversion and transport.
The four changes in call time were +344, +205, -256 and +111 ms.
The reported percentage compared medians, 5017.5 and 5077 ms. Over the
same runs the median lookup fell from 217.5 to 4 ms. Two of four
complete indexes improved.

We rebuilt `f77c60d` with the original timing counters and compared it
with `916d6f0` again. The median call time rose 1.8%, from 4945 to 5036 ms.
Changes by pair were +315, -221, -51 and +395 ms. Median lookup fell from
216 to 4.5 ms. The complete index fell 2.0%, from 5177.5 to 5076.5 ms,
with two wins in four pairs.

### Where the additional time appeared

We added the same internal timers to both revisions in another four
alternating pairs. The first call spent an extra 104 to 169 ms outside
the handler in every pair. Cache lookup saved 154 to 216 ms in every
pair. Together those intervals got shorter in all four pairs. Later
calls showed no consistent direction outside the handler. The document
parser itself won two pairs and lost two. Its implementation was
unchanged between these revisions.

| Interval, ms | f77c60d | 916d6f0 | Median paired change |
| --- | ---: | ---: | ---: |
| Cache lookup | 209.5 | 5 | -204.5 |
| First call outside the handler | 168.5 | 306 | +129.5 |
| Lookup plus first call outside the handler | 378.5 | 311.5 | -65.5 |
| Later calls outside the handler | 695 | 705 | +8 |
| Document parsing | 3102.5 | 3057.5 | +40.5 |
| Other handler work | 1118.5 | 1041 | -100 |
| All MATLAB calls | 5092.5 | 5098.5 | +83.5 |
| Complete index | 5325 | 5153.5 | -118.5 |

Each build column shows the median of four runs. The final column
takes the median after subtracting the older time within each pair.
The operations need not give the same result. The pattern is consistent
with startup work moving into the first timed call when the separate
version lookup went away. These measurements cannot attribute that
cost to a specific queue or transport step.

We tested one possible explanation by restoring the version request before
the first file batch in the newer build. It took 290 and 320 ms in the
lookup interval. Subtracting handler time from the first call left 777 and
784 ms with the request, versus 287 and 222 ms without it. Restoring the
request did not improve the first call. We kept the launch version.

The original sample cannot establish a slowdown in the document parser.
For example, the two control runs with 25 files per call in that probe spent 3367 and
2457 ms inside the document parser alone. The difference between those two
runs exceeds the earlier 59.5 ms median shift. The new timers separate the
intervals for future comparisons.

## Pilot experiments

Each group ran once in each order. Each run used a new MATLAB process
and an empty parse cache. Times below cover the complete initial index in ms.
The [per-batch measurements](matlab-cold-index-batches.csv)
also include the historical comparison and a transfer test with 100
longer files.

| Trial | Files per call | First | Second | Decision |
| --- | ---: | ---: | ---: | --- |
| MATLAB reads files | 25 | 5288 | 4279 | Control for the version and transfer trials |
| Request version separately | 25 | 6580 | 5925 | Reject |
| Encode the return value as JSON | 25 | 5187 | 4929 | No consistent win |
| MATLAB reads files | 25 | 5093 | 5082 | Control for batch sizes |
| MATLAB reads files | 50 | 4557 | 4958 | Smaller saving |
| MATLAB reads files | 100 | 4334 | 4782 | Reduce the number of calls |
| Server supplies text | 25 | 3847 | 4503 | Keep source preparation |
| Server supplies text | 100 | 3144 | 3517 | Keep both changes |
| Server supplies text and MATLAB returns JSON | 100 | 2910 | 3648 | Keep the existing MVM response format |

In the batch-size trials, time outside MATLAB's handler fell from 962 and
932 ms for eight calls to 526 and 586 ms for two. The time in the handler
outside the document parser was still 967 and 974 ms for two calls.
With server-supplied text that last interval fell to 10 and 14 ms.
Node file reads are separate and included in the index timer.

A pilot with 100 UTF-8 files, each with a BOM and 190 lines of comments,
completed one source batch in 3745 ms. Its complete index took 3793 ms.
The batch-size pilot returned all six catalogs before Windows held the
last temporary folder open at cleanup. We removed the empty folder
after shutdown. No cleanup time enters the results.

For the `version_wire` group the server used `916d6f0` with timing
probes. The `version` variant requested the version over the MVM.
The `json` variant encoded the batch in MATLAB and decoded it in Node.
The `batch` group varied only the path count. The `prepared` group sent
source text. Its `nodejson` variant also used JSON for the response.
The `large` group used the longer comments. The `history` group added
the same probes to both earlier revisions. Adjacent runs form pairs.

## Behaviour and tradeoffs

- Set `MATLAB.workspaceIndexSourceBatchSize` to send normalized text.
  Serena selects 100. Clients that omit it retain 25 paths per call.
  A positive `maxFileSizeForAnalysis` retains the MATLAB disk reader
  and its early size check.
- The server reads uncached files concurrently within one batch. It uses
  the same UTF-8, BOM and newline handling as single-file disk indexing.
  It retains the exact source used for parsing and pairs the returned
  declarations by path. Open documents keep their existing precedence.
- MATLAB runs the same document parser sequentially. Both input paths
  use the same size and error handling. Prepared results omit source
  fields that the server already owns.
- A larger batch can use more memory and delay cancellation while the
  MVM is busy. The server checks for cancellation after reading files
  and again after the call. It still commits with the original write token.
- Deploy the server bundle and MATLAB files together. The batch handler
  now has a second output for elapsed time.

## Reproduce and interpret the timers

Run the MATLAB check from the server root.

```matlab
addpath('matlab', 'tests/helpers')
times = benchmarkWorkspaceParsing();
```

The [12 timed rounds](matlab-cold-index-handlers.csv) used 100 files
in one MATLAB process. We excluded a warmup round and rotated the order.
The disk handler took a median of 978.75 ms. The prepared handler took
854.96 ms and won eight pairs. The direct document loop took 824.11 ms.
The check compared every file path and all code data after removing
`timeToIndex`. Source creation, Node work and MVM transfer are outside
this comparison. A separate build overlapped part of this MATLAB run.
Use the isolated results as supporting evidence.

The pilot CSV repeats run totals on every batch row. Read those totals
once per run. `batch_ms` measures the whole MVM call. `document_ms`
sums the document parser calls. `file_handler_ms` includes file preparation
and parsing. `total_handler_ms` also includes optional JSON encoding.
The pilot used temporary timers around each call to
`parseInfoFromDocument` and the outer handler. The shipped handler keeps
only the outer timer. The residual includes scheduling and conversion
in both directions. It cannot isolate network time.

The [Serena report](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_cold_indexing.md)
includes the commands, paired session results and the workload with
branches. Each trial used Windows, MATLAB R2026b, Node 26.15.1 and Python
3.13.18 on one Intel Core Ultra 9 285H. The OS file cache remained intact.
