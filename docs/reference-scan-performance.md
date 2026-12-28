# MATLAB reference scans

See [MATLAB test-impact scans](test-impact-scans.md) for repeated caller searches.

On 256 callers, the median time inside Serena's RPC fell from **47.6 ms
to 19.1 ms** with only the server changes. With both changes, the live
MATLAB request for 128 callers fell from 100.1 ms to 45.4 ms. The request
used a bound name and an existing workspace index.

## Isolate the cost

A Node CPU profile exposed a measurement error. The navigation harness
wrote its statistics to disk on every path lookup. The synchronous file
writer took 323 samples in the profile. We disabled statistics writes
in both benchmark processes. The contract tests keep them enabled.
A second profile on 512 files with four callers showed repeated URI
parsing and normalization while reading indexed files.

The control used this repository at `c65622e` and Serena at `86a0c429`.
Windows ran on an Intel Core Ultra 9 285H with Node 26.15.1 and Python
3.13.18. Each worker used its own server and client on a shared tree.
The stdio harness supplied parsed functions and a fixed path map.
Each round rotated the starting worker. The driver compared the complete
Serena results outside the timers. All matched.

## Trials

These numbers measure the full RPC, including stdio and JSON conversion.
They exclude client admission. The trials used the control client, four
warmups and 15 measured rounds. Each caller had one call. File counts
exclude the target. Values are median / inclusive p95 in ms.

| Trial | Other files | Callers | Control | Directory reuse | Also reuse URIs |
| --- | ---: | ---: | ---: | ---: | ---: |
| scan | 256 | 256 | 44.660 / 66.348 | 36.515 / 51.403 | 15.447 / 32.401 |
| scan_sparse | 512 | 4 | 24.260 / 31.453 | 17.555 / 23.936 | 7.013 / 11.813 |

1. **Check a resolved path once per scan** (`dir`). Many sites resolve
   to one file. Each candidate still needs its own scope, private function
   lookup and path resolution. Reuse the directory decision for identical
   paths during candidate verification. The dense RPC improved in 15/15
   rounds. The sparse trial had only four sites and won 10/15. Its
   difference also includes run variation. A regression test changes a
   directory into a function file between queries.
2. **Keep lexical URI conversions** (`uri`). Store the normalized path
   and compute the canonical URI on demand. Only the native platform
   shares these conversions. The map holds up to 4096 distinct file URI
   strings and clears on the next insertion. It stores no file status,
   revisions or resolution results. Both workloads beat the control in
   all 15 rounds. A test alternates Windows and Linux conversions.

The `factor` trial crossed both client versions with both server versions
for 24 rounds on 256 callers. With the original client, median RPC time
fell from 47.611 to 19.074 ms. With the new client, it fell from 49.548
to 18.976 ms. With both changes the complete request took 74.100 ms
against 183.614 ms for the control.

We also tested 4608 other files with four callers (`overflow`). This
exceeds the URI limit. The median RPC fell from 131.257 to 83.348 ms.
The complete request improved in 12/12 rounds. The relative gain was
smaller than on the 512-file sparse workload.

## Retained heap

The [heap samples](reference-uri-heap.csv) record bytes from six fresh
processes per build. We reversed the order each round. Each process
loaded the URI utilities, collected garbage and recorded its initial
heap. It then ran three passes, starting at URI zero each time. We
subtracted the initial value for each process before taking medians.

| URIs in pass | Control growth, MiB | New growth, MiB | Extra, MiB |
| ---: | ---: | ---: | ---: |
| 512 | 0.122 | 0.845 | 0.723 |
| 4096 | 0.123 | 6.048 | 5.925 |
| 20480 | 0.153 | 6.252 | 6.099 |

This probe measures retained JavaScript heap with generated paths.
Path length affects the cost. The index can already hold some strings
in a live server. The measurement excludes native allocations.

## Reproduce

Use the [paired driver and comparison instructions](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_reference_performance.md).
The [request samples](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-reference-timings.csv)
include both pilots, the four-way comparison and the live runs.
For the directory-only pilot, apply only the `WorkspaceReferenceScan.ts`
change to the control along with the common harness. Run the driver with
the original client and the three servers in order `base`, `dir`, `uri`.
Use `--rounds 15` with the default workload and then with
`--files 512 --callers 4`.

Run the heap probe from each server root with
`node --expose-gc --require tsx/cjs probe.cjs`. The four values are bytes.

```js
const {canonicalFileKey, toCanonicalFileUri, tryGetNormalizedFsPath} = require(process.cwd() + '/src/utils/CanonicalUriUtils.ts')
const used = () => { global.gc(); return process.memoryUsage().heapUsed }
function scan(count) {
    for (let i = 0; i < count; ++i) {
        const value = 'file:///c%3A/Work/Project/Source%20Files/%2Bpkg' + i + '/caller.m'
        canonicalFileKey(value)
        tryGetNormalizedFsPath(value)
        toCanonicalFileUri(value)
    }
}
const initial = used()
scan(512)
const small = used()
scan(4096)
const full = used()
scan(20480)
const after = used()
console.log([initial,small,full,after].join(','))
```
