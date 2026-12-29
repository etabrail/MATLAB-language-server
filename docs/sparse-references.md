# Single-caller reference latency

The [earlier scan study](reference-scan.md) reduced the work in a
repeat search. One caller still had long delays on new names. In the
[paired follow-up](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_sparse_searches.md)
we measure both final revisions, including repeat searches, shuffled
visits, and the 32- and 128-caller controls.

The [follow-up](search-peaks.md) measures the slowest visits
and the cost of resolving a name across 128 callers.

## Hypotheses

The [lookup trace](lookup-stream.md) found long delays between
submission and receipt of a local MATLAB response. A reference
search with one path request still made a new MATLAB call for each
uncached name. We tested two ways to reduce the number of calls.
Both use MATLAB to resolve paths. The index only selects names to
check.

Use 128 possible callers. One file calls each of 36 or 104 public
functions once. Four warmups search for the last four names. The
remaining 32 or 100 names form the first-visit sample. A repeat
pass includes the four warmup names. The 36-name runs include
two repeat passes. Each worker uses live MATLAB. We alternate
request order every round and compare the full results.

The [pilot data](sparse-reference-trials.csv) hold Serena at
`0cb6fee0`. The control server is `14e9aeb`. Each row below
compares two workers from the same launch. Times are median /
inclusive p95 in ms. Maxima exclude warmups. Wins count faster
first visits in the same round.

| Trial | First worker | First visits, control | First visits, trial | Max, control / trial | Wins | Repeats, control | Repeats, trial |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `group104` | Control | 11.504 / 55.788 | 4.098 / 5.686 | 63.266 / 131.370 | 98/100 | 4.074 / 5.316 | 4.227 / 5.379 |
| `group36` | Trial | 11.055 / 46.673 | 3.989 / 5.058 | 56.017 / 94.622 | 31/32 | 3.553 / 4.543 | 3.405 / 4.545 |
| `scope104` | Trial | 11.755 / 59.802 | 3.954 / 5.487 | 66.956 / 100.531 | 97/100 | 3.644 / 4.644 | 3.707 / 4.504 |
| `scope36` | Control | 12.724 / 46.252 | 3.558 / 5.773 | 63.485 / 88.837 | 31/32 | 3.917 / 5.009 | 3.915 / 5.010 |

### Trial 1. Use the existing single-name path

For a local Windows batch of length one, return an array containing
the result of `resolvePath(identifier, contextFileUri, scopeKey)`.
This can verify up to 64 current-folder entries. The first-visit
p95 fell in both trials. But the folder includes files unrelated
to the caller. The slowest first visit took 131.370 ms. One group
also raised the repeat median by 3.8%. We discarded this approach.

### Trial 2. Check names used by the caller

On a single cache miss, take the block of 32 leading identifiers
that contains the requested name. Keep names that have a matching
indexed M-file in the caller's directory. Ask MATLAB about them in
the original batch. In `scope104`, three first visits exceeded
30 ms against 25 for the control. The three occurred at the first
names of the remaining blocks. First-visit RPC p95 fell from
57.997 to 3.505 ms. In `scope36` it fell from 44.676 to 3.382 ms.

We kept the narrower selection. It avoids work on unreferenced
directory entries. These trials cannot rank the two methods by
small timing differences. Each pilot has one launch per size.
The pilot used the first scope containing the name. The final
implementation uses the matched call's scope. It runs the selector
only for a single uncached request on a local Windows session with
room in the disk-path cache. It leaves multi-request batches alone.

Each extra path uses the same caller, path epoch and resolver
scope. Only a successful extra resolution can enter the cache.
Extra items have no output slots. The caller still gets its own
path, miss or error. The ordinary lookup rules apply on later
visits, including private shadowing. An epoch change prevents an
older reply from filling the new cache.

## Limits

A search that starts a block can take longer. In `scope104` the
sum of the first 100 measured visits fell from 2,232.678 to
618.071 ms. The maximum increased by 33.575 ms. A short session
that visits only one name in each block can pay for unused work.

The first warmup includes workspace preparation. Across the
two scope pilots, the four warmups took 2,267.080 and 813.379 ms
for the control and 793.652 and 1,931.434 ms for the trial.
The second worker to launch had the larger total in both runs.
See the paired study for reversed launch orders on the same
workloads. The results cover a stream of queries in a session.
They do not establish faster startup.

## Reproduce

Use the updated Serena driver with the control Serena source
for both workers. Set the path variables to absolute checkout
paths. Build the servers with `npm.cmd run package`. Run from
the updated Serena root. Use the pair order in the table.

```powershell
$base = @('--pair','base',$baseClient,$baseServer)
$scope = @('--pair','scope',$baseClient,$scopeServer)
$work = @('--files',128,'--callers',1,'--spread','--stream',104,'--rounds',204)
$live = @('--matlab',$env:MATLAB_PATH,'--interleave-live','--include-warmups')
uv run python scripts/compare_matlab_references.py @scope @base @work @live --output scope104.csv
```

For 36 targets use 104 rounds. For the directory pilot, apply
only the single-name change described above to the control. For
the scope pilot use the updated server and select the first scope
that contains the name. The paired report gives the machine,
sample aggregation and checks.

## Verification

TypeScript, ESLint and all 1,480 tests passed. The new resolver
test checks output cardinality, successful reuse across a buffer
edit, isolation across callers, retry after a miss or error, and
path invalidation. The production bundle built with seven warnings.
The live probe resolved `bundleProbe.m` on protocol 56.

```powershell
npm.cmd run package
.\node_modules\.bin\tsc.cmd --noEmit
npm.cmd run lint
npm.cmd test
node build/checkBundle.cjs --live
```
