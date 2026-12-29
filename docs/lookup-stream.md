# Consecutive MATLAB lookups

See [first reference searches across many callers](reference-batches.md) for batched resolution.

The [first-lookup study](first-lookups.md) measured 58.335 ms at
p95 when a single worker visited a new function on every edit.
On the same 53-file workload, the original server (`c6fb5b7`)
took **61.583 ms** at p95 across four launches. The update took
**14.933 ms**. The median fell from 16.388 to 8.386 ms.

The timer covers one unsaved edit, one definition and one
reference search. The two requests use the same call site.
We switched request order every two rounds. Each launch had
four warmups and 48 measured rounds. The [Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_lookup_stream.md)
includes the warmups, larger projects and a shuffled visit order.

## Is MATLAB searching more slowly?

Three 48-round pilots gave p95 values of 56.764, 37.089 and
51.043 ms. We then traced 96 visits in a 101-file project.
We compared rounds above 30 ms with the rest. The times below
are medians in ms. We measured each interval separately.

| Interval or event | Up to 30 ms | Over 30 ms |
| --- | ---: | ---: |
| Rounds | 66 | 30 |
| Total on the client | 14.640 | 55.413 |
| Pipe setup | 0.167 | 0.174 |
| MATLAB handler | 2.492 | 2.435 |
| Submit to connection, excluding handler | 2.987 | 41.712 |
| Connection to decoded result | 0.194 | 0.195 |
| Earlier regular reply completed between submission and connection | 6/66 | 22/30 |

We added temporary timers to `LocalReply.ts` and `resolveNameToPath.m`.
Node used `performance.now()` at entry, before `feval`, on pipe
connection, after decoding and when the regular promise settled.
MATLAB used `tic` at handler entry and sent `toc` with the path.
No clock alignment was necessary. We subtracted elapsed intervals.

The [trace](lookup-stream-trace.csv) includes the number of earlier
calls still pending at entry. The worker exited before the final
regular result arrived. We left that cell empty. The client total
minus the time inside the local reply helper is `other_ms`.

The handler took about the same time in both groups. The long
interval includes dispatch, scheduling, encoding and pipe connection.
Earlier completions were more common during long waits. This
correlation does not identify the scheduler or transport as the
cause. It suggested reducing the number of requests sent to MATLAB.

## Trials

1. **Verify all names in small folders.** On the first exact
   current-folder match we used `which` to check each M-file in
   folders with at most 128 entries. We included the matches in
   the local reply. Two 53-file runs reached 11.551 and 8.741 ms
   at p95. The first warmup took 922 and 785 ms. The unmodified
   pilot with warmup logging took 700 ms on that first round.
2. **Send the requested path first.** We sent it through the
   pipe and delivered the other names in a second output of the
   regular MATLAB call. P95 was 10.077 and 9.887 ms. The first
   rounds still took 899 and 856 ms. The second request could
   still wait for MATLAB. We dropped the extra asynchronous state.
3. **Limit the work.** In a separate MATLAB process, we created
   a fresh folder for each size. We ran `rehash` and located the
   first file. We timed `dir('*.m')` and a loop over the names
   with `isvarname` and built-in `which`. On the first pass,
   checking 53, 101, 128 and 257 files took 28.235, 37.222,
   59.342 and 90.951 ms. The listings took 0.6 to 2.3 ms.
   The [samples](lookup-stream-costs.csv) include two more passes.
4. **Check 32 entries at a time.** We split the listing into
   consecutive groups. A miss loaded the group containing the
   requested name. P95 was 14.138 ms with 53 files, 12.330 ms
   with 101 and 12.565 ms with 261. One measured round in the
   small project took 100.918 ms. A later group can add a delay.
5. **Check up to 64 entries.** This covered the small folder in
   one call and kept the number of extra checks below 64 in
   larger folders. We used this size for the repeated comparison.
   We did not establish an optimal group size.
6. **Wait for the next lookup.** We tried requesting a group
   only after the disk cache held a result. We ran the immediate
   version, two delayed launches and the immediate version again.
   The second round took 158.34 and 120.60 ms with the delay,
   versus 7.87 and 15.19 ms with immediate verification. Pooled
   p95 after warmup was 17.476 versus 11.861 ms. We kept immediate
   verification for this consecutive-lookup workload.

The gain comes with a tradeoff. In the main comparison the median
first warmup rose from 853 to 1063 ms. Including all four warmups,
the median sum of 52 timed intervals fell from 2138 to 1507 ms.
A short session confined to one name may see only the extra cost.

## When the server can reuse a result

The group optimization applies to local Windows sessions on the
R2024b and later branch. MATLAB must resolve a bare identifier
to the exact file `pwd/name.m` before any retry in the caller's
package root. The server asks for neighbors only when a full group
fits within the 1,024 paths retained across edits.

MATLAB lists the current folder's M-files and locates the requested
entry. The listing cost depends on folder size. The group size
bounds the additional name checks. For each other entry, MATLAB
checks the identifier and accepts only the exact path reported by
built-in `which`. The local reply carries the requested file first.
The ordinary MATLAB return value is still the requested path.
A regular reply that wins the race supplies no neighbors.

The server stores paths under the same path epoch, canonical
caller and scope as the request. The existing invalidation rules
apply. Saves, watched file changes, dirty closes and path changes
clear these paths. A buffer edit keeps disk paths but invalidates
in-flight reads. The server still resolves local declarations
and reads the current ranges. A disk change without a notification
can affect an entry before its first explicit lookup.

## Verification

From the updated server root, set `$old` to an absolute checkout
path at `c6fb5b7`. Install dependencies and put MATLAB on PATH.

```powershell
npm.cmd run package
npm.cmd run lint
npm.cmd test
node build/checkBundle.cjs --live
$env:MLS_ORIGINAL = $old
matlab -batch "addpath('tests/helpers'); compareFirstLookups(getenv('MLS_ORIGINAL'))"
matlab -batch "r = runtests('tests/matlab/matlabls/handlers/navigation/tResolveNameToPath.m'); assertSuccess(r)"
```

All 1,477 server tests and six MATLAB tests passed. The checks
cover caller and scope isolation, edits, path invalidation during
a lookup, and 130 functions across three groups with an invalid
identifier in the listing. All 42 comparisons with the previous
resolver matched. Both builds reported seven warnings. The live
bundle resolved `bundleProbe.m` on protocol 56.

We used Windows 11, Intel Core Ultra 9 285H, MATLAB R2026b
and Node 26.15.1. These results do not measure remote sessions,
other releases or projects where most files are outside MATLAB's
current folder.
