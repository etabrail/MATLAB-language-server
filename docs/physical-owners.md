# Reuse physical owners across MATLAB reference searches

See [the response encoding study](reference-entity-rows.md) for the cost of sending owner metadata.

With 128 caller files, median repeat latency fell from **12.574 to
11.443 ms** in four live MATLAB sessions per build. The updated pair
won 214 of 288 repeat searches. First visits fell from 20.666 to
19.829 ms. See the [paired measurements](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_owner_searches.md)
for launch order, warmups, client costs, controls and single requests.
This follows the [path lookup trials](search-peaks.md).

## Why look at owners?

The path resolver can answer a repeated query from its cache.
Each response still needs the current physical owner of every site.
A Node CPU profile of the indexed harness used 256 callers, 36 names,
four warmups and 100 measured requests. Over the last three quarters
of the sample stream, 718 samples included `buildReferenceFiles`.
Of these, 441 included `preparePhysicalOwners`. The profile showed
line indexing, path parsing and symbol flattening under that call.
Use the profile for attribution only. The elapsed times below exclude
profiling.

## Trials

1. **Reuse one analysis per parse.** Keep a weak map from the
   indexed `MatlabCodeInfo` to its analysis. Require the same
   normalized text. Leave pinning, consistency checks, owner selection
   and response IDs inside each request. This is the `weak` trial.
2. **Check the cost of reuse.** With 512 long functions, the trial
   retained about 1.92 MiB extra after collection. It retained a
   second line index for callers already prepared by a reference
   scan. It also built a file entity even when a function owned
   every site.
3. **Share offsets and defer the file entity.** Use the parse as the
   line index owner in both the simple reference scan and physical
   analysis. Check file bounds using the file range. Build the file
   name and package metadata only for a file entity. Keep these two
   changes together in the final `shared` trial. Their individual
   contributions are unmeasured.

A reparse replaces the map key. Rebuilding a class aggregate creates
a new parse for each contribution. The map cannot keep an obsolete
parse alive by itself. While a parse remains live, its materialized
declarations and offsets can occupy memory. There is no fixed byte
limit. No result list, path decision or client admission survives
through this map.

### Server only

Use Serena `0398cca7` on both sides with server `0da4e49` as the
baseline. The indexed harness uses the navigation provider with
fixed path answers. Each trial pools two opposite launch orders.
Each worker visits four warmup names, 32 new names and 72 repeats.
Every name has one site in each of 128 files. The table gives the
median RPC time and median / inclusive p95 total time in ms.
RPC includes JSON and stdio. Wins use total time in the same round.
See the [individual requests](owner-search-trials.csv).

| Trial | Visits | RPC base | RPC trial | Total base | Total trial | Wins |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| weak | First | 5.639 | 4.856 | 11.520 / 14.836 | 10.087 / 13.355 | 48/64 |
| weak | Repeat | 6.678 | 5.417 | 14.273 / 19.166 | 12.946 / 16.542 | 110/144 |
| solo | First | 6.224 | 5.580 | 13.820 / 16.391 | 13.130 / 15.544 | 41/64 |
| solo | Repeat | 7.193 | 5.889 | 15.732 / 18.502 | 14.425 / 17.074 | 125/144 |

The final server (`solo`) cut median repeat RPC by 18.1%. Its
first-visit total fell in one launch order and rose in the other.
Repeat medians fell in both orders. In the second order the
repeat maximum rose from 49.785 to 66.243 ms. The pooled p95
decreased. The first and final trials used separate processes.
Compare each trial to its own baseline.

### Time and retained heap

The [owner benchmark](../tests/helpers/benchmarkPhysicalOwners.cjs)
prepares each caller and its offsets before measurement. It creates
a fresh read tracker for each sweep and resolves one site in the last
call line of every function. It records the first sweep and the
median of 25 sweeps after five more warmups. It forces two collections
before and after the trial in a separate Node process. The measured
heap change includes runtime allocations. Small differences can be
noise. It does not measure peak process memory.

Each row shows medians over three launches per build. The numbers
in each cell give **baseline / trial**. Times use ms. Extra heap is
the difference of median heap changes, in KiB. See the
[raw samples](owner-memory.csv). The `prepared` rows measure the
first reuse trial after preparing callers. The `shared` rows measure
the final code against a fresh baseline.

| Trial | Files | Calls per file | First | Warm | Extra KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| prepared | 128 | 36 | 2.805 / 2.870 | 0.949 / 0.268 | +1 |
| prepared | 2,048 | 1 | 19.179 / 18.543 | 11.354 / 3.019 | +2,349 |
| prepared | 512 | 256 | 11.736 / 13.548 | 6.829 / 0.903 | +1,968 |
| shared | 128 | 36 | 2.853 / 2.439 | 0.987 / 0.253 | −90 |
| shared | 2,048 | 1 | 17.423 / 15.546 | 11.331 / 3.491 | +1,480 |
| shared | 512 | 256 | 12.409 / 7.573 | 6.609 / 0.989 | +317 |

The long-file trial cut the extra retained heap to about 0.31 MiB.
The first sweep also got faster. The warm sweep for 2,048 files
took 0.472 ms longer than the first reuse trial. We kept the final
version for its lower memory cost and its gains over the baseline.

## Reproduction

Use Windows, Node 26.15.1 and Python 3.13.18. Give both server
worktrees the same installed dependencies. Run from the parent
of `base-server`, `server` and `base-client`. Use the Python environment
of the Serena checkout. The paired study gives the live commands.

```powershell
$bench = 'server/tests/helpers/benchmarkPhysicalOwners.cjs'
foreach ($run in 1..3) {
    $order = if ($run % 2) { 'base-server','server' } else { 'server','base-server' }
    foreach ($case in @(@(128,36), @(2048,1), @(512,256))) {
        foreach ($tree in $order) {
            node --expose-gc $bench $tree $case[0] $case[1]
        }
    }
}
$driver = 'base-client/scripts/compare_matlab_references.py'
$a = @('--pair','base','base-client','base-server')
$b = @('--pair','server','base-client','server')
$work = @('--files',128,'--callers',128,'--stream',36,'--rounds',104,'--include-warmups')
python $driver @a @b @work --output soloA.csv
python $driver @b @a @work --output soloB.csv
```

For `weak` and `prepared`, use the baseline with only the
`PhysicalFileAnalysis.forParse` factory, its weak map and its call
in `NavigationReadTracker.getPhysicalFile`. Use the final benchmark
script for both builds.

## Verification

All 1,484 tests passed, including a same-length local function rename
followed by a switch to a script. The test checks the current owner
and revision in each response. TypeScript, ESLint and the production
build passed. Both bundles emitted seven webpack warnings. The live
probe resolved `bundleProbe.m` on protocol 56.
