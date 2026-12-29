# Smaller MATLAB reference responses

For 256 callers, the server encoded the entities and runs in **44,329 bytes**
instead of 99,113 bytes. This saves 55.3% of that part of the response.
The file revisions, diagnostics and RPC envelope add the same cost in both
formats. The [protocol](matlab-analysis-protocol.md#matlabreferenceswithstatus)
defines the two optional flags. Existing v56 clients keep their negotiated
format.

## Production bundles with MATLAB R2026b

The final pair used server `60998c4` and Serena `3de3fe5b`. The controls
used server `9983ce3` and Serena `bb10a5aa`. Across four launch pairs
with 128 callers, median repeat time fell **13.3%**. The pair won 259
of 288 repeats. Live first visits fell 8.7%. The indexed one-caller
control saw a 0.094 ms increase for first visits and little change
on repeats.

| Live requests | Baseline median / p95 (ms) | Updated median / p95 (ms) |
| --- | ---: | ---: |
| 128 first visits | 19.513 / 27.524 | 17.819 / 25.591 |
| 288 repeats | 12.252 / 15.191 | 10.628 / 12.926 |

The [results and reproduction steps](https://github.com/etabrail/serena/blob/perf/paired-queries-1229/docs/03-special-guides/matlab_reference_rows.md)
include raw requests, launch order and the dense control. All four
client and server combinations returned the same results on an
eight-name compatibility run. Five additional tests passed with live
MATLAB.

## What we tried

The [previous study](physical-owners.md) reduced the cost of finding a
physical owner. Every search still sends its identity, metadata and two
nested ranges. We compared three ways to reduce this work.

1. **Keep a canonical key beside each parsed URI.** For a host-platform
   file URI, reuse the key in the existing 4,096-entry URI map. Compute
   the key on first use. This saved some work in repeated scans. In four
   indexed comparisons with 256 callers, repeat median RPC fell from
   11.899 to 10.709 ms. First visits rose from 10.481 to 10.836 ms.
   Total first-visit latency grew 7.9% and only 64 of 128 visits won.
   We dropped this change.
2. **Send a row of scalar fields.** Send the same values in a fixed order.
   Leave the grouping of sites untouched. On a client that expanded every
   row, repeat RPC fell from 12.670 to 10.902 ms. Client time rose from
   11.213 to 11.676 ms. The median total fell 6.0%. First visits cost
   2.7% more. This trial exposed the cost of rebuilding nested objects.
3. **Reuse decoded metadata in Serena.** Keep the server stateless across
   requests. Serena can reuse an equal, immutable row before it binds the
   current file and owner. With the same workload the pair cut repeat
   median from 21.334 to 18.746 ms in a fresh comparison. The client
   limits reuse to the first 1,024 entities so a longer scan can retain
   its beginning.

These times come from Windows, Node 26.15.1 and Python 3.13.18.
The indexed provider used fixed path answers. Each comparison used a
fresh baseline from server `9983ce3` and Serena `bb10a5aa`. The two or
four runs alternated launch order. Each worker made four warmups,
32 first visits and 72 repeats. The driver rotated request order and
compared complete results. See the
[client study](https://github.com/etabrail/serena/blob/perf/paired-queries-1229/docs/03-special-guides/matlab_reference_rows.md)
for the full method, controls and regressions.

## Isolate serialization

The [benchmark](../tests/helpers/benchmarkReferenceRows.mjs) creates one
function and one owned site per file. It times run formation, row
conversion and JSON serialization together. It omits revisions and
the outer response. It checks the run data and local owner IDs before
timing. Each process discards 20 warmups per format and switches the
first format each round. The table gives median and inclusive p95
milliseconds for 100 rounds on Linux with Node 24.24.0. This isolated
test uses the encoder alone. The supported server runtime is Node 26.

| Callers | Object bytes | Row bytes | Objects median / p95 | Rows median / p95 | Row wins |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 128 | 49,449 | 22,057 | 0.204 / 0.785 | 0.121 / 0.769 | 73 |
| 256 | 99,113 | 44,329 | 0.295 / 0.882 | 0.185 / 0.762 | 85 |
| 1,200 | 465,787 | 208,987 | 1.991 / 7.184 | 1.275 / 6.023 | 87 |
| 2,048 | 796,507 | 358,235 | 3.335 / 11.279 | 2.341 / 10.156 | 89 |

Run the command from this checkout. Compare the [samples](reference-entity-encoding.csv)
within each caller count and round. The benchmark excludes path resolution,
transport and decoding.

```powershell
foreach ($n in 128,256,1200,2048) {
    node tests/helpers/benchmarkReferenceRows.mjs $n > "encoding-$n.csv"
}
```

## Verification

The isolated encoder and decoder agreed on all three formats.
The checks covered four entity kinds, long run lists,
changes of owner and role, and an unresolved owner. The paired comparison
with the prior decoder matched 10,092 owner links per format across
18 additional cases.

TypeScript, ESLint, both production builds and all 1,485 server
tests passed on Windows. Both builds reported seven webpack warnings.
The Windows connection stopped responding during a separate
2,048-caller comparison. That incomplete run contributes no timings.
