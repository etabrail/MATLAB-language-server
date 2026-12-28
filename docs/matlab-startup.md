# Cold MATLAB startup before indexing

This study isolates the interval from the language server's launch
message to a successful MVM attachment. The client disables workspace
indexing. The server starts a new MATLAB process for each sample.
Neither a workspace notification nor a client timeout counts as an
attachment.

The [previous workspace study](large-workspace-indexing.md) found that
most launch time preceded `initmatlabls`. The [client study and session
data](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_ready.md)
cover launch, connection and attachment on the same clock. The baseline
is `8d48f7b`. The host ran MATLAB R2026b on Windows 11 Pro.

## Locate the cost

A diagnostic run with MATLAB's `-timing` switch reported 1.38 s in
`main`, 1.49 s in `LM Startup` and 0.69 s in `Engine Startup`. The
startup file marker appeared at 5.48 s. The client measured 6.459 s
from launch to the connection file and 7.094 s from adapter creation
to readiness. The MATLAB and client clocks have different origins.
We excluded this diagnostic launch from the paired results.

Three more fresh launches timed the initialization code. A probe
called `isMATLABReleaseOlderThan('R2024a')` once before the exclusion
loop to isolate its first use. Times below are in milliseconds.

| Operation | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Resolve server directory and run `genpath` | 40.2 | 41.6 | 42.9 |
| First release check | 274.6 | 279.6 | 294.8 |
| Exclude directories from saved path | 29.5 | 31.2 | 29.6 |
| Install `restoredefaultpath` shadow | 86.9 | 99.0 | 96.5 |
| Install `edit` shadow | 71.5 | 78.7 | 70.8 |
| Install `input` shadow | 64.1 | 66.2 | 65.5 |
| Total through viewer setup | 649.9 | 686.5 | 691.0 |

The total includes all steps, including those omitted from the table.
The later release check for the `clc` shadow took under 0.4 ms.
This suggested two ways to reduce repeated work.

## Experiments

1. **Skip Java.** The launch with `-nojvm` won one of four pairs.
   We kept the launcher unchanged.
2. **Read the release once.** All three release boundaries are the
   first release of a year. We read `version('-release')` and pass
   the numeric year to path exclusion and shadow setup. The same
   release supplies the connection report. This variant alone won
   one of four launches. We tested it with the path change to see
   how much startup work it actually removed.
3. **Install the shadows in one path update.** Capture both MATLAB
   function handles in their original folders. Return to the MATLAB
   root. Add the shadow folders in their final search order with one
   `addpath` call. Register the two original functions.
4. **Check the working directory.** The first combined version kept
   a nested reset callback in the same scope as `onCleanup`. The
   session stayed in the MATLAB root. The startup test failed even
   though all four instrumented pairs attached sooner. We rejected
   that version. The reset callback now calls a separate function
   with the server folder and release year. The test checks the
   working directory and shadow resolution before and after an
   actual `restoredefaultpath`.

## Verify the corrected implementation

Four more pairs used temporary `tic` and `toc` probes in both
builds. The table shows medians in milliseconds from the `traced`
rows of the [phase data](matlab-startup-phases.csv).

| Phase | Baseline | Updated |
| --- | ---: | ---: |
| Resolve folder, check release and exclude paths | 356.3 | 50.6 |
| Install function shadows | 245.0 | 110.4 |
| Apply editor settings | 3.2 | 113.5 |
| Initialize communication | 26.4 | 25.0 |
| Subscribe the variable viewer | 34.6 | 30.5 |
| Build and encode connection data | 12.9 | 10.5 |
| **Total** | **677.8** | **340.6** |

Editor settings took longer in all four pairs. Measuring the whole
function captures that cost. The measured interval fell by **49.8%**.
Each pair saved between 237 and 392 ms. In the separate comparison
without timers, median launch to attachment fell by **7.1%** across
12 pairs. Most startup time still lies outside this function.

To repeat the phase measurements, start a timer before resolving
`folder` in `initmatlabls`. Take successive readings after path
exclusion, shadow setup, editor settings, communication setup,
viewer setup and `jsonencode` in `logConnectionData`. Pass the
timer and readings to the local function. Subtract adjacent
readings to calculate durations. Write one row after the last
reading. The interval excludes file publication and attachment.
Serena turns off project event listeners. Leave this setting
unchanged. Run four rounds with the updated server first and
reverse order each round.

The `profile` rows describe the rejected prototype. Its `rest_ms`
covers all work after shadow setup through encoding. Empty cells
indicate phases that the probe did not time separately. Match
sessions by trial, round and position. The production files
contain no diagnostic timers.

## Compatibility and checks

Keep the three MATLAB files together. The internal helpers
`matlabls.setupShadows` and `matlabls.utils.preventSavingFolderToPath`
now take the release year as their second argument. The public
startup command and connection data format stay the same. This
study tested R2026b on Windows. It did not run the earlier release
branches for the 2022, 2023 and 2024 cutoffs.

From the server root, use a fresh MATLAB process. The test resets
the session path. It checks connection metadata, working directory,
shadow order and resolution, removal of a temporary folder from the
path and reinstallation of the server after a reset.

```powershell
matlab -wait -batch "addpath('matlab','tests/helpers'); testMatlabStartup()"
```
