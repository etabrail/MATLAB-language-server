# Reuse MATLAB reference analysis across requests

See [repeated calls in a reference search](reference-lookups.md) for the next trials.

On 1,585 indexed files, the median time for `matlab/resolveTestImpact`
fell from **46.556 to 32.913 ms** with the original Serena client.
The new server won 31 of 32 rounds. The inclusive p95 fell from
55.401 to 40.583 ms. See the [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_workspace_admission.md)
for the total time, live MATLAB runs and confirmation samples.

## Why repeat searches cost time

The [previous study](impact-workspace.md) reused work within a single
test-impact request. The next request still rebuilt each file's scopes,
imports, source offsets and dynamic dispatch analysis. For example,
one repeat search with four callers in 2,049 files prepared all 2,049
files. Only five files contained the target name.

We tested the following changes in sequence. Each worker used the same
control client. Each [sample](reference-preparation-trials.csv) measures
one complete request. The table gives median RPC times in ms. This
interval includes JSON conversion and stdio. Wins compare reuse with
the text variant in the same round.

| Trial | Operation | Other functions | Callers | Base | Text | Reuse | Wins |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| sparse | References | 2,048 | 4 | 20.955 | 17.245 | 4.939 | 24/24 |
| branch | Impact | 1,024 | 64 | 33.692 | 29.772 | 25.721 | 19/24 |
| dense | References | 256 | 256 | 17.374 | 15.840 | 16.433 | 12/24 |
| small | Impact | 8 | 1 | 3.034 | 2.610 | 3.000 | 12/24 |

1. **Text.** Look for path builtins in the indexed text before creating
   a source index. This removed one physical file lookup per ordinary
   file. It beat the control in 21, 15, 18 and 15 rounds respectively.
2. **Reuse.** Keep the prepared file in a weak map keyed by its parsed
   `MatlabCodeInfo`. Check the URI and text before reuse. Keep files
   with class aggregates, ambiguous imports or shadowable path builtins
   out of the map. This helped most when only a few files contained
   the name. In dense searches the server must still resolve each call
   and build the response. The last two trials showed no consistent
   benefit over Text.

## Retained memory and the first scan

The first reuse variant kept six empty arrays and two empty sets for
ordinary files. We tested one shared empty dispatch result and one
read-only empty set for verified clears (`compact`). We measured
JavaScript heap growth in six fresh processes per variant. Each process
indexed 3,000 short functions, collected garbage, timed the first
preparation and ran four more passes. It collected garbage again after
releasing the last scan. The table gives medians of the per-process
differences and first-pass times.

| Series | Server | Heap growth, bytes | First preparation, ms |
| --- | --- | ---: | ---: |
| Pilot | Base | 1,642,088 | 21.948 |
| Pilot | Reuse | 5,549,032 | 22.701 |
| Pilot | Compact | 3,686,016 | 22.039 |
| Confirmation | Base | 1,637,720 | 22.454 |
| Confirmation | Final | 3,774,412 | 22.531 |

The compact variant removed about 48% of the extra retained heap in
the pilot. Its median RPC on `share` fell from 4.492 to 4.302 ms
(15/28 wins). In `sharedImpact`, 48 test scripts called wrappers
through `feval`. The median rose from 28.250 to 29.337 ms and p95
rose from 31.636 to 37.359 ms (9/28 wins). We kept the compact
representation for its lower memory cost. It gave no consistent
latency gain.

The final server also skips prefetch work for cached parses.
On a miss it checks path builtin names on the source used for analysis.
The [heap samples](reference-preparation-heap.csv) show an extra
**2.04 MiB** for 3,000 files in confirmation. The first scan took
about the same time. The probe isolates file preparation. It excludes
the navigation tracker, native memory, MATLAB and initial indexing.
Files with more scopes and calls can retain more memory.

## What stays specific to a request

The tracker still pins the entry and checks it before return.
A reparse supplies a new key. A weak key lets the runtime release old
analysis when the index and active requests release that parse.
Path resolution, candidate verification, caller chains and coverage
remain specific to the current target. A regression test alternates
two targets, edits a test script that uses `feval` and checks both sets
of selected suites again.

In the final paired comparison, the sparse reference RPC fell from
13.544 to 4.220 ms. The wide impact RPC stayed near 23.5 ms. Its p95
rose from 31.527 to 38.108 ms. That request traces 96 callers and 96
test scripts with no unrelated functions. Compare builds within each
trial because processes and system load differed between trials.

## Reproduction

Use MATLAB-language-server `38fbf6d` and Serena `e5d2fd71` as controls.
The host ran Windows 11 Pro on an Intel Core Ultra 9 285H with
Node 26.15.1 and Python 3.13.18. The paired driver used the indexed
navigation harness, four warmups and rotating worker order. It checked
all results outside the timers. Impact adds one test script per caller.
Each tree also contains the target.

For Text, use the indexed text in the builtin prefetch loop with
`SourceIndex.forEntry` for missing text. Keep the control's mentions
map. For Reuse, add the weak map lookup and insertion to the second
loop. Keep the original empty collections. Compact also shares empty
collections. All three pilots still prefetch from indexed text on
every request. Set the variables to those checkouts. Run from Serena.

```powershell
$f = 'scripts/compare_matlab_references.py'
$c = '../serena-control'
$b = '../server-control'
$first = @('--pair','base',$c,$b,'--pair','text',$c,$text,'--pair','reuse',$c,$reuse)
python $f @first --files 2048 --callers 4 --rounds 24 --output sparse.csv
python $f @first --impact --files 1024 --callers 64 --rounds 24 --output branch.csv
python $f @first --files 256 --callers 256 --rounds 24 --output dense.csv
python $f @first --impact --files 8 --callers 1 --rounds 24 --output small.csv
$second = @('--pair','reuse',$c,$reuse,'--pair','compact',$c,$compact)
python $f @second --files 2048 --callers 4 --rounds 28 --output share.csv
python $f @second --impact --files 1024 --callers 48 --indirect --rounds 28 --output sharedImpact.csv
```

Run the [heap probe](../tests/helpers/benchmarkReferencePreparation.cjs)
once per process from the same directory. Rotate the starting variant
each round. Pass a server root with its Node dependencies installed.
The columns are file count, initial bytes, final bytes, growth in bytes
and first preparation in ms.

```powershell
$probe = '../MATLAB-language-server/tests/helpers/benchmarkReferencePreparation.cjs'
node --expose-gc $probe $b
node --expose-gc $probe ../MATLAB-language-server
```
