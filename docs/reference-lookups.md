# Repeated MATLAB calls in a reference search

See [the follow-up study](reference-runs.md) for reference encoding and latency at 5,120 sites.

The median round trip for 2,048 references fell from **28.543 to
16.559 ms** with the same Serena client. The updated server won all
32 rounds. The inclusive p95 fell from 33.792 to 23.213 ms.
The [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_reference_ranges.md)
contains the confirmation samples (`factor`), client experiments and live
MATLAB results. The [server samples](reference-lookup-trials.csv)
cover the two server changes below.

## Hypothesis

[File preparation](reference-preparation.md) already reuses scopes and
dispatch data. A file with many calls to one name still triggers the
same private-folder check, URI conversions and resolver lookup for each
candidate. A Node CPU profile of 32 callers with 64 calls each showed
samples in `resolveCandidate`, `indexedPrivateFunction` and the canonical
URI helpers. We tested whether repeated calls could share resolution
while retaining every physical site.

## Separate resolution from prefetch

Each trial used the control client. The table gives median RPC time in
ms. This includes JSON conversion and stdio. Wins compare each change
with the preceding column in the same round.

| Trial | Functions | Callers | Calls per caller | Base | Lookup | Wins | Both | Wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| repeated | 32 | 32 | 64 | 29.284 | 16.819 | 23/24 | 17.178 | 12/24 |
| single | 256 | 256 | 1 | 15.261 | 14.838 | 14/24 | 15.428 | 10/24 |
| impact | 64 | 32 | 8 | 20.701 | 15.844 | 22/24 | 17.845 | 7/24 |

1. **Lookup** reuses the previous decision for adjacent candidates
   with the same caller URI, scope, ordered expressions, expected
   target key and direct-match flag. For the repeated fixture the
   2,048 ordinary calls form 32 runs. The scan retains one decision
   at a time. Each site still gets its own role, ambiguity handling,
   diagnostic and range. A change in the lookup inputs ends the run.
2. **Both** also sends just the first lookup in each such run to the
   batch resolver. The production resolver already combines duplicate
   requests before calling MATLAB. Filtering earlier saves construction
   of the duplicate requests and their path keys.

The indexed harness uses a fixed path map. Filtering the batch gave
no consistent gain there. It increased median RPC time in the impact
trial. The single-call workload offered no adjacent calls to combine.
We measured the batch change separately with the production resolver.

## Live batch trial

We built both servers in production mode. Each session used a new
client, server and MATLAB R2026b process. Each ran the repeated
fixture with four warmups and 24 measured requests. We restarted the
trial after a change to the benchmark driver's arguments interrupted
an earlier run. The CSV includes only the complete sequence.

| Session | Server | Median RPC, ms | Median total, ms |
| ---: | --- | ---: | ---: |
| 1 | Lookup | 16.222 | 39.097 |
| 2 | Both | 15.338 | 39.223 |
| 3 | Both | 14.584 | 36.354 |
| 4 | Lookup | 16.759 | 41.639 |

With batch filtering, pooled RPC median / p95 fell from
16.452 / 22.113 to 14.931 / 19.293 ms. We kept the change because
both live sessions had lower median RPC times and sent fewer duplicate
lookups to the resolver. Two sessions per build give limited evidence
about the size of that gain.

The final confirmation varied the call columns across files. The
server-only result at the top of this page uses that trial. A separate
test places identical callers in two folders. One folder has a private
shadow. The test removes the public path mapping for the next query and
checks the two unresolved sites. A fresh scan starts without a prior
decision. Workspace and path revision checks still apply to the attempt.

## Reproduce

Use Windows 11 Pro, Node 26.15.1 and Python 3.13.18 to match this run
on a Core Ultra 9 285H. Use server `f110593` and Serena `63e113c8` as
controls. For Lookup, copy the updated server and restore only the
`prefetchExpressions(allCandidates...)` statement in
`WorkspaceReferenceScan.ts` from the control. Install Node dependencies
in each server tree. Run the driver from the updated Serena tree with
assertions enabled.

```powershell
$f = 'scripts/compare_matlab_references.py'
$c = '../serena-control'
$b = '../server-control'
$l = '../server-lookup'
$m = '../MATLAB-language-server'
$pilot = @('--pair','base',$c,$b,'--pair','lookup',$c,$l,'--pair','both',$c,$m)
python $f @pilot --files 32 --callers 32 --sites 64 --rounds 24 --output repeated.csv
python $f @pilot --files 256 --callers 256 --rounds 24 --output single.csv
python $f @pilot --impact --files 64 --callers 32 --sites 8 --rounds 24 --output impact.csv
npm.cmd --prefix $l run package
npm.cmd --prefix $m run package
$live = @('--pair','lookup',$c,$l,'--pair','both',$c,$m,'--pair','both',$c,$m,'--pair','lookup',$c,$l)
python $f @live --matlab 'C:\Program Files\MATLAB\R2026b' --files 32 --callers 32 --sites 64 --rounds 24 --output batchLive.csv
```

Functions exclude the target. Impact adds a test script for each
caller. Indexed workers rotate after each round. The driver checks
owners and sites or test chains and compares complete decoded results
outside the timer. All measured sessions exclude startup and initial
indexing. An empty `local_seeds` column indicates a reference query.
In live rows, `position` identifies the session.
