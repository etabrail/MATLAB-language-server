# MATLAB path lookups after unsaved edits

See [the follow-up study](first-lookups.md) for first visits to new names.

Removing a local variable can turn a nested read into a call to
another file. The [binding study](binding-expressions.md) measured
93.395 ms for that definition. On the same seven expressions in
this study the median fell from **93.006 ms to 5.646 ms**.
The [paired results](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_path_edits.md)
include the client, both request orders and first uses of new names.

## Where the time went

In a two-file pilot on server `5245475`, a definition followed by
references took 182.077 ms at the median after the local variable
disappeared. The first request took 86.166 ms and the second took
94.277 ms at their respective medians. The reverse order took
169.542 ms in total. This suggested two costly path lookups.

1. **Share one disk lookup.** The definition used an empty scope
   key. Reference verification used the lexical scope key. MATLAB
   receives only the name and context file. Removing the scope key
   from both resolver keys cut the median total from 175.533 to
   97.758 ms in 12 pairs. We narrowed this change to candidate
   prefetch and verification in [WorkspaceReferenceScan](../src/indexing/WorkspaceReferenceScan.ts).
   These candidates already contain their scope-specific expressions.
   Other consumers keep their original scope keys.
2. **Retain paths across edits.** A buffer change cleared every
   resolution even though the MATLAB path and disk files stayed
   the same. Keeping all path results across edits with the original
   keys took 11.196 ms against 178.077 ms in 12 pairs. We rejected
   unrestricted retention. It kept misses and accumulated a result
   for every distinct lookup until the next disk or path event.
3. **Limit retention.** We combined file-level verification with
   retention of successful lookups. On each edit we cleared the map
   above 1,024 entries. Otherwise we removed misses. This took
   9.126 ms against 175.228 ms in 48 pairs. The size test below
   exposed a sharp cost at the boundary.
4. **Separate the lifetimes.** Keep the first 1,024 successful keys
   in a disk map. Keep misses and additional hits for the current
   revision. A 1,025-name batch now repeats one lookup after an edit.
   Clearing both maps would repeat all 1,025. The limit is a retention
   budget. It does not restrict batch size or the number of results.

## Cost at the boundary

The [probe](../tests/helpers/benchmarkPathEdits.cjs) fills the real
resolver through its batch API with a simulated MATLAB response.
It times only `invalidateCache('buffer')`. It then repeats the batch,
counts names sent back to MATLAB and checks every result. One batch
can send many names. The counts do not measure network round trips.

The table uses 24 samples per cell after six warmups. We rotated the
first variant. Time columns give median / inclusive p95 in microseconds.
Counts give repeat names for the cutoff and split variants.

| Entries | Misses | Cutoff time | Split time | Cutoff count | Split count |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0 | 0.400 / 1.085 | 0.300 / 0.855 | 0 | 0 |
| 64 | 0 | 2.900 / 11.590 | 0.500 / 0.885 | 0 | 0 |
| 64 | 16 | 6.000 / 7.500 | 0.650 / 1.085 | 16 | 16 |
| 1,024 | 0 | 32.700 / 56.410 | 2.850 / 4.365 | 0 | 0 |
| 1,024 | 256 | 14.300 / 20.525 | 2.000 / 3.185 | 256 | 256 |
| 1,025 | 0 | 3.600 / 6.495 | 3.250 / 4.640 | 1,025 | 1 |
| 1,025 | 256 | 3.400 / 5.000 | 2.700 / 5.440 | 1,025 | 256 |
| 4,096 | 0 | 9.450 / 10.700 | 7.400 / 9.000 | 4,096 | 3,072 |
| 4,096 | 1,024 | 8.200 / 12.100 | 7.700 / 11.665 | 4,096 | 3,072 |

The [raw observations](path-edit-costs.csv) include the initial
three-way trial and the four-way comparison above. Variant numbers
0 through 3 mean baseline, unrestricted, cutoff and split. The
baseline repeated every name. Unrestricted retention repeated none,
including misses. The split design favors early keys until a full
invalidation. Names beyond the limit can still require MATLAB after
each edit. We did not establish an optimal limit.

## Correctness and reproduction

[PathResolver](../src/providers/navigation/PathResolver.ts) advances
the read epoch on every edit. An earlier completion cannot populate
the new revision. Errors stay uncached. Saves, watched changes, dirty
closes and path epoch changes clear both per-caller maps. The server still
checks local variables, imports, private files and the current
declaration. It retains no declaration ranges in the path cache.
Like other path lookups, reuse depends on receiving disk and path
notifications. An unreported disk change can now remain unseen
across unsaved edits.

On local Windows sessions, [WorkingFolderPaths](../src/providers/navigation/WorkingFolderPaths.ts)
keeps up to 1,024 simple names that MATLAB resolved in a batch.
The caller and the matching `.m` file must both be in the synchronized
working folder. An unrelated source edit there keeps the result.
Before reuse in a new revision, the server checks that the file still
exists and looks for P-code, MEX files, live scripts, models, Stateflow
charts, App Designer apps and class folders. MATLAB resolves the name
again if the server finds a competitor. A change to
the target evicts that name. Other folders, P-code notifications,
unknown changes and path changes clear the table. Scoped names and
misses always use the ordinary per-caller rules.

Set `$base` to a checkout at `5245475`. Install dependencies in both
checkouts. Run from the updated server root with MATLAB on PATH.

```powershell
node tests/helpers/benchmarkPathEdits.cjs $base .
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
```

The probe numbers checkouts in argument order. With two arguments
the update is variant 1. For the four-way trial insert the two
intermediate policies from steps 2 and 3 before the updated checkout.

TypeScript, lint and 1,474 tests passed. The production build
reported seven warnings, as did the baseline. The live bundle resolved
`bundleProbe.m` on protocol 56. Measurements used Windows 11,
Intel Core Ultra 9 285H, Node 26.15.1 and MATLAB R2026b.
