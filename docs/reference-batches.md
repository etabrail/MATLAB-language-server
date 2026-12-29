# First reference searches across a common set of callers

The first search for each of 36 new functions took **92.376 ms**
at the median with the original pair and **18.764 ms** with the
update. Each function had 32 callers. The updated pair won 72 of
72 comparisons across two launch orders. On the second pass the
median rose from 8.781 to 9.187 ms. These are live MATLAB R2026b
results on Windows 11 with an Intel Core Ultra 9 285H, Node
26.15.1 and Python 3.13.18.

The [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_reference_stream.md)
has the individual requests, the larger and smaller projects,
the separate client trials and commands. The baseline was server
`f3fb699` and Serena `31a74b09`. The two server trials below held
Serena at that revision. The final comparison also includes the
Serena change. All times are in ms. Tables show median / inclusive p95.

The [repeat-search study](reference-scan.md) retests the second
pass in both launch orders. It also measures three changes to
candidate selection and path lookup.

## Why test batches?

The [single lookup study](lookup-stream.md) covered edits to one
caller. A reference search can send many callers to
`resolveNamesToPaths` in one MATLAB call. This happens when the
server verifies a name that it has yet to resolve in those contexts.

In the single-worker pilot (`base`), the median of 36 new searches
was 92.775. The median RPC was 88.996. The next 40 searches used
the same names, including the four warmups. The medians fell to
6.917 and 3.714. The RPC includes the server, transport and JSON.
That difference suggested testing reply delivery first.

## Trial 1. Return completed batches sooner

We enabled the existing local Windows reply channel for batch
requests. MATLAB sends the same result string through the pipe
after it restores the working directory. The first complete reply
wins. The regular call still supplies the result if the pipe fails.
Other sessions use the regular call. Both routes share the response
decoder, path synchronization checks and epoch rules.

In `local` we changed only delivery. The first worker in each round
alternated. A comparison includes one request to each worker.

| 32 callers | Original | Local reply | Faster pairs |
| --- | ---: | ---: | ---: |
| New target, total | 91.711 / 95.125 | 14.957 / 17.632 | 36/36 |
| New target, RPC | 88.218 / 91.904 | 11.169 / 14.226 | 36/36 |
| Repeat, total | 9.193 / 11.356 | 8.381 / 11.936 | 28/40 |

Keep early delivery. It accounts for most of the first-pass gain.
The second pass usually has the paths already. The small difference
on repeats changed direction across runs.

## Trial 2. Group names before looking them up

The original handler already searched once per distinct name on
each path. It still looked up the error and result maps for each
caller. It also converted every caller path before checking whether
the global search succeeded.

We used `unique` in first-seen order and expanded the paths and
errors by position. Only unresolved names without errors need a
package-root retry. Each directory uses its own group of names.
This preserves order when two roots supply different files with
the same name. The server keeps separate cache entries per caller
and scope. The change adds no path cache and keeps protocol 56.

We first measured the complete handler without transport. Each
row has 24 pairs after four warmups. The first handler alternated.
The [raw samples](reference-batch-costs.csv) include the warmups as
rounds -3 through 0. Both handlers received identical JSON. We
compared their full result strings and checked the working folder
in all 252 pairs. All matched.

| Requests | Names | Original | Grouped | Faster pairs |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 0.457 / 0.921 | 0.414 / 1.000 | 20/24 |
| 4 | 1 | 0.535 / 0.702 | 0.449 / 0.549 | 24/24 |
| 4 | 4 | 1.475 / 1.911 | 1.361 / 1.574 | 20/24 |
| 32 | 1 | 1.133 / 1.352 | 0.718 / 1.039 | 24/24 |
| 32 | 8 | 3.525 / 3.797 | 2.729 / 3.104 | 23/24 |
| 128 | 1 | 2.743 / 2.961 | 1.237 / 1.443 | 24/24 |
| 128 | 8 | 5.127 / 5.598 | 3.240 / 3.730 | 24/24 |
| 512 | 1 | 9.494 / 10.045 | 3.541 / 3.783 | 24/24 |
| 512 | 8 | 12.053 / 12.930 | 5.661 / 6.220 | 24/24 |

We also compared both versions with local delivery in `split`.
At 128 callers the new-target median barely changed. It went from
32.101 to 32.011. Grouping won 15/32 pairs and raised p95 from
36.587 to 38.211. Median RPC rose from 21.312 to 21.926. We kept
grouping for the lower direct handler cost and the shared lookup
code. This live trial did not establish a further latency gain.

## Reproduce the measurements

Run from the updated server root with dependencies installed.
Set `$old` to an absolute path to the baseline server checkout.
Use a separate output file to preserve the recorded samples.

```powershell
$env:MLS_ORIGINAL = $old
matlab -batch "addpath('tests/helpers'); compareReferenceBatches(getenv('MLS_ORIGINAL'),fullfile(tempdir,'reference-batches.csv'))"
matlab -batch "r = runtests('tests/matlab/matlabls/handlers/navigation/tResolveNameToPath.m'); assertSuccess(r)"
npm.cmd run package
npm.cmd run lint
npm.cmd test
node build/checkBundle.cjs --live
```

To rebuild the delivery-only variant, use the updated
`PathResolver.ts` with the baseline batch handler. Add the optional
`replyId` input and the final three lines that send the local reply.
Keep the original maps. Run the paired driver with the baseline
client and the settings in the paired study.

All 1,478 server tests and seven MATLAB resolver tests passed.
The new cases cover local delivery before the regular reply,
duplicate requests, a miss, an item error and its retry, and
independent package roots. The production builds reported seven
warnings each.
