# Reuse one workspace during MATLAB test-impact analysis

See [analysis reuse across requests](reference-preparation.md) for the next set of trials.

On a tree of 1,089 files, the median time for `matlab/resolveTestImpact`
fell from **56.128 to 37.533 ms** with the same Serena client.
The server traced 64 callers of one function to 64 test scripts.
It won all 32 rounds. The inclusive p95 fell from 75.264 to 46.855 ms.
The [paired study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_workspace_paths.md)
gives total request times, live MATLAB results and sample data for this comparison.

## Where the time went

The [previous study](test-impact-scans.md) kept file analysis across hops.
Each reverse search still copied the eligible keys, rebuilt an ordered
map, visited every file in three dispatch passes and checked its tracked
entry again during candidate collection. With 65 searches and 1,089 files,
that meant 70,785 map insertions per request on this workload.

We tried four changes. The [server samples](impact-workspace-trials.csv)
include each measured request. Use `rpc_ms` to compare server variants.
It includes framed stdio and JSON conversion. Each comparison below
uses one client version. Times are medians in ms.

| Trial | Other functions | Callers | Rounds | Control | Keys | Map | Pin |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| scans | 512 | 64 | 24 | 36.625 | 35.592 | 32.428 | 28.495 |
| large | 2,048 | 32 | 20 | 76.085 | 73.212 | 52.768 | 50.908 |
| dense | 64 | 64 | 20 | 22.530 | 21.690 | 20.800 | 19.318 |

1. **Keys.** Reuse the eligible workspace and its read-only set from the
   outer attempt. Keep the seed catalog separate. It can also include
   undiscovered input files. This change alone won 16/24, 14/20 and
   10/20 rounds respectively. It also gives each full search the same
   set identity.
2. **Map.** Keep one ordered map for that set. Revisit path builtins,
   ambiguous imports and failed or skipped entries on each search.
   Replace refreshed entries in place. Leave class-folder searches
   separate. This beat Keys in 19/24, 16/20 and 12/20 rounds.
   The first prototype read a constructor parameter from a field
   initializer before the harness assigned it. It failed before timing.
   We moved initialization into the constructor for the trials. The
   final engine creates the workspace when it builds the graph.
3. **Pin.** File preparation already pins the entries. Remove the extra
   tracked read in the identifier loop. The tracker still checks every
   pinned dependency before return. A changed snapshot invalidates the
   attempt. A retry starts with a fresh workspace. Pin beat Map in
   20/24, 17/20 and 16/20 rounds.

## Limit dispatch work

For the fourth trial we collected dispatch files in a second ordered
map during preparation. It includes scripts with global clears, calls
to `run`, dynamic evaluation, directory and path changes, string dispatch
and all files that require renewed analysis. Each scan still verifies
the calls for its own target. Ordinary identifier searches retain the
full file map.

| Trial | Functions | Callers | Pin | Dispatch | Dispatch wins |
| --- | ---: | ---: | ---: | ---: | ---: |
| dispatch | 512 | 64 | 26.303 | 25.361 | 12/24 |
| dispatchLarge | 2,048 | 32 | 49.148 | 36.542 | 22/24 |
| dispatchDense | 64 | 64 | 18.350 | 17.541 | 15/24 |
| dispatchSolo | 512 | 0 | 5.593 | 5.617 | 12/24 |

Keep the smaller dispatch set for large workspaces. It costs one extra
map entry per selected file for the duration of the attempt. With a
single search there was no clear gain. In the dense case p95 rose from
25.648 to 29.055 ms. Each table used a separate process group. Compare
variants within a row.

The final paired `indirect` trial used `feval` in all 32 test scripts.
The median RPC fell from 33.484 to 26.394 ms. A regression test also
traces two successive indirect calls through an open buffer whose disk
version lacks the call. It checks both failed and skipped file reports.

## Reproduce

Use Serena at `6159d33b` for the control client and this server at
`057a5c8` for the control server. Run the current Serena comparison
script on Windows with Python 3.13.18 and Node 26.15.1. The test host
used an Intel Core Ultra 9 285H. See the paired study for checkout setup
and the final comparison commands.

For intermediate variants, apply the steps above in sequence to separate
server checkouts. For Keys, pass the eligible result to both eligibility
lookups in the reference engine and remove the set copy in the scanner.
For Map, add the refresh set and ordered workspace map. Leave the
candidate loop's tracked read and all three dispatch loops in place.
For Pin, remove that read. Dispatch uses the restricted loops. The final
source factors the dispatch predicate into `needsDispatchScan`.

Run these commands from Serena. Set the variables to the corresponding
checkout paths. Each worker uses the same generated tree, a fixed path
map and parsed fixtures. The driver discards four warmups, rotates worker
order each round and compares full results outside the timers.

```powershell
$f = 'scripts/compare_matlab_references.py'
$trials = @('--pair','base',$c,$b,'--pair','keys',$c,$keys,'--pair','map',$c,$map,'--pair','pin',$c,$pin)
python $f @trials --impact --files 512 --callers 64 --rounds 24 --output scans.csv
python $f @trials --impact --files 2048 --callers 32 --rounds 20 --output large.csv
python $f @trials --impact --files 64 --callers 64 --rounds 20 --output dense.csv
$last = @('--pair','pin',$c,$pin,'--pair','dispatch',$c,$m)
python $f @last --impact --files 512 --callers 64 --rounds 24 --output dispatch.csv
python $f @last --impact --files 2048 --callers 32 --rounds 24 --output dispatchLarge.csv
python $f @last --impact --files 64 --callers 64 --rounds 24 --output dispatchDense.csv
python $f @last --impact --files 512 --callers 0 --rounds 24 --output dispatchSolo.csv
```
