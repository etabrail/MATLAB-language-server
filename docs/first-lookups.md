# First lookup of a MATLAB function

See [consecutive lookups](lookup-stream.md) for the single-worker timing study.

The [previous study](https://github.com/etabrail/serena/blob/1b317fae/docs/03-special-guides/matlab_path_edits.md)
left a median of 103.632 ms
for a new function name. With the same 27-file workload, server
`dd14d76` took **104.892 ms** in this run. The updated server took
**17.858 ms**. Inclusive p95 fell from 170.170 to 27.695 ms.
The updated server was faster in all 48 pairs.

Each time covers one unsaved edit, a definition and a reference
search in Serena. The server and the file index were ready. The
name was new to the query sequence. These numbers exclude startup.
See the [paired results and reproduction commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_first_lookups.md)
for both request orders, unchanged callers and consecutive names.

## Where the delay occurred

The baseline pilot took 112.485 ms on first visits and 13.057 ms
on repeats. We first tested whether MATLAB spent the difference
searching the path. These are medians / inclusive p95 in ms.

| Stage | MATLAB alone | Live MATLAB trace | Live MATLAB and Node trace |
| --- | ---: | ---: | ---: |
| Release checks | 0.114 / 0.290 | 0.362 / 0.540 | 0.332 / 0.528 |
| Introspection context | 0.064 / 0.209 | 0.183 / 0.394 | 0.180 / 0.305 |
| `resolveFile` | 3.708 / 15.894 | 10.271 / 33.199 | 11.476 / 39.408 |
| Built-in `which` | 0.427 / 0.987 | n/a | n/a |
| Parse start to lookup start | n/a | n/a | 22.941 / 55.077 |
| Parse through regular MVM reply | n/a | n/a | 95.948 / 134.948 |
| Lookup through regular MVM reply | n/a | n/a | 74.627 / 158.719 |

In the [phase samples](first-lookup-phases.csv), `standalone` uses
50 new M-files in the current directory. We called `which` once
on the first file before the loop. We timed both methods with
`tic` and `toc`. We ran `which` first on odd samples and last on
even samples. All 50 paths agreed. We excluded two warmups.

The two live runs used the baseline with temporary timers. We
recorded elapsed time at each MATLAB stage before writing the row.
In `fulltrace` we also timed each awaited `mvm.feval` with
`performance.now()` in Node. We matched the calls in start order.
The first two names were warmups. The next 24 first visits took
113.114 ms at the median in `traceRun` and 114.084 ms in `fulltrace`.

The lookup began before the parse promise settled on all 24 visits.
The local parse result was already available. The two durations
overlap. The MVM interval includes scheduling, execution and delivery.
The trace cannot separate those costs. It suggested that supplying
the finished lookup result earlier could help more than a faster search.

## What each trial changed

Each pilot compared two workers on 24 first visits. Each row has
its own control. The last row uses the combined changes as its
control. The other rows use `dd14d76`. Times are medians in ms.

| Hypothesis | Control | Trial | Faster pairs | Decision |
| --- | ---: | ---: | ---: | --- |
| An exact current-folder match alone removes the delay | 109.821 | 109.521 | 12/24 | Insufficient alone |
| Updating a direct call without a fresh parse suffices | 114.151 | 109.244 | 16/24 | Test with earlier delivery |
| A Windows pipe can deliver the completed lookup sooner | 98.430 | 41.766 | 24/24 | Keep |
| Combine earlier delivery and direct call edits | 105.862 | 27.717 | 24/24 | Keep both |
| Test the exact match again after both changes | 30.673 | 21.289 | 24/24 | Keep a limited form |

The first and last trials tried `which` before release selection and
used `fullfile`. The final version restricts the shortcut to the
R2024b and later branch. For a bare identifier, MATLAB must return
the exact current-directory path ending in `.m`. Other results go
through the existing resolver. We kept the package-root retry and
tested that MATLAB restores its current directory.

For single lookups in a local Windows session, MATLAB sends the
path or miss after it restores the directory. The first complete
reply wins. The regular MATLAB call still runs and supplies the
result if the pipe is unavailable. Other sessions keep the regular
transport. The protocol stays at 56. No query runs ahead of the user.

A direct call can change its name without a matching declaration
in this buffer. The previous parse must account for every occurrence.
An initial sweep found two edits that merged a call with the outer
`abs` or split it again. The incremental parser declined both. We
kept those as explicit full-parse cases and used `sqrt` for the
distinct name. All 896 accepted edits matched a fresh MATLAB parse.
The suite also checked all 22 deliberate deferrals.

## Other lookup contexts

We timed the MATLAB handlers directly. Each trial compared 52 new
names per category with the original resolver in one MATLAB process.
We alternated which handler ran first. We excluded the first four
names per category. The table gives medians in ms. Each trial has
a separate control.

| Target | Original | Exact match | Original | Check `isfile` before `which` |
| --- | ---: | ---: | ---: | ---: |
| Current folder | 8.354 | 1.349 | 8.974 | 1.381 |
| Other folder on path | 6.956 | 7.603 | 8.185 | 8.502 |
| Only in the caller's package root | 145.961 | 135.806 | 147.255 | 139.298 |
| Missing in both folders | 262.627 | 260.051 | 264.682 | 271.006 |

The [exact match](first-lookup-contexts.csv) added 0.647 ms at the
median for the other folder. That difference changed sign when
we considered only the first handler for each name. An early
sample suggested a cost for misses. The full sample did not
confirm it. In a [second trial](first-lookup-isfile.csv) we built
the candidate path first and called `which` only if `isfile` was true.
The extra check gave mixed results. We left it out.

Both trials matched all 208 original paths or misses. The two
handlers share MATLAB state. Use these measurements to understand
the shortcut. Only the separate-worker tests measure client latency.
The package-root retry remains expensive. These trials do not
establish a gain for remote sessions or other MATLAB releases.

## Reproduction and checks

Use this server checkout with dependencies installed. Set
`$base` to the absolute path of a checkout at `dd14d76`. Start
PowerShell in the updated server root with MATLAB on PATH.

```powershell
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
node --import tsx tests/helpers/verifyFunctionEdits.ts
$env:MLS_ORIGINAL = $base
matlab -batch "addpath('tests/helpers'); compareFirstLookups(getenv('MLS_ORIGINAL'),fullfile(tempdir,'lookup.csv'))"
matlab -batch "r = runtests('tests/matlab/matlabls/handlers/navigation/tResolveNameToPath.m'); assertSuccess(r)"
```

The resolver comparison also checked 14 names in each of three
contexts. The cases include shadowed names, packages, classes,
a script, built-ins and a missing file. All 42 comparisons and
five MATLAB tests passed. TypeScript, lint and 1,475 tests passed.
Both production builds reported seven warnings. The live bundle
resolved `bundleProbe.m`. We used Windows 11, Intel Core Ultra 9
285H, Node 26.15.1 and MATLAB R2026b.
