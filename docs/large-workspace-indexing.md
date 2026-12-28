# Cold startup and indexing in large MATLAB workspaces

See the [startup follow-up](matlab-startup.md) for launch to attachment with indexing disabled.

The [previous index study](matlab-cold-workspace-indexing.md)
reduced file handling and transport costs. The [first reference
study](cold-references.md) found no consistent gain from sending
400 files instead of 100 per call. This study keeps the batch size
at 100. It tests launch options and reduces the number of document
parser calls inside each MATLAB batch.

The [pilot CSV](large-workspace-trials.csv) records 11 sessions.
The [paired results and reproduction commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_large_startup.md)
cover the production builds. We used server `84eac63` and Serena
`8e5a6240` as the baseline. All sessions ran on one Windows 11 Pro
host with an Intel Core Ultra 9 285H and MATLAB R2026b.

## Locate the cost

A new session with 1,024 functions returned the full symbol catalog
in 27.930 s. The client reached readiness in 13.901 s. The index
took 13.887 s. The timers overlap, so do not add them to predict
the result time. Of the 13.667 s spent in MATLAB calls, 11.628 s
ran inside the file handler. Node spent 53 ms reading and preparing
source, 30 ms looking up stored parses and 12 ms decoding results.

## Launch trials

We expected that starting fewer services or computation threads
could reduce startup latency. We changed one switch at a time.
Each session used a fresh process and empty parse cache. The first
build switched after each pair. Times are medians in seconds.
A win is a shorter interval within the same pair.

| Switch | Files | Ready, default / trial | Ready wins | First catalog, default / trial | Catalog wins |
| --- | ---: | ---: | ---: | ---: | ---: |
| `-singleCompThread` | 512 | 17.465 / 21.138 | 0/2 | 25.547 / 29.057 | 0/2 |
| `-nojvm` | 128 | 17.166 / 19.927 | 1/3 | 20.540 / 23.104 | 1/3 |

Neither switch gave a repeatable startup gain. We kept the launch
settings unchanged. Without Java, the standalone check wrote the
connection file and parsed a function. All three live runs returned
the catalog. In the last pair only 44 ms separated the two first
results. These small samples do not establish a general slowdown.

### Initialization timers

For the thread trial, we timed the body of `initmatlabls` up to
connection data encoding. In all four runs this took 0.722 to
1.121 s. Path setup took 414 to 464 ms. Shadow setup took 233 to
590 ms. Communication setup took 25 to 40 ms. The launch-to-connection
interval was 16.654 to 22.982 s. Most of the interval lies outside
the timed initialization body. Attachment took 116 to 127 ms with
no retries.

The first instrumented run passed timers to a helper with its old
signature. It failed to publish the connection file. We corrected
the probe and excluded that launch. Its idle process was present
during part of the thread trial. Treat those timings as exploratory.
We removed the timers before the production comparison.

The CSV uses `startup` for the thread trial and `jvm` for the Java
trial. `before_attach_ms` subtracts the launch timestamp from the
connection timestamp. `attach_ms` runs from connection to client
readiness. The last eleven fields report successive initialization
steps and their total. Empty fields indicate unmeasured intervals.

To repeat the switches, put a JavaScript launcher beside the baseline
bundle in `out`. Use this content for `single.js` and replace the
switch with `-nojvm` for `nojava.js`.

```js
process.argv.push('--matlabLaunchCommandArgs=-singleCompThread')
require('./index.js')
```

Use the startup benchmark in Serena with `--cold-only`. Pass the
default script before `single.js` for two rounds at 512 files.
Pass `nojava.js` before the default script for three rounds at
128 files. The uninstrumented version reports the client and
index timings only.

## Share parser setup

The MATLAB profiler attributed 3.879 s to `computeCodeData` over
160 calls after a one-file warmup. It attributed 2.099 s to
`getSectionData`, including 1.897 s in `analyzeCode`. These are
inclusive times. The same handler took 3.178 s without profiling.

We tested whether a single document parse could handle several
independent functions. The pilot concatenated 128 short functions
in different group sizes and checked the number of function scopes.
The first pass increased group size. The second reversed the order.
Times exclude splitting and transport.

| Functions per parse | Ascending pass, ms | Descending pass, ms |
| ---: | ---: | ---: |
| 1 | 1,559.4 | 1,413.8 |
| 4 | 639.1 | 605.0 |
| 16 | 378.3 | 394.6 |
| 64 | 347.7 | 309.8 |
| 128 | 341.4 | 359.7 |

Most of the reduction appeared by 16 functions. We chose 32 to
bound the number of files that could need a second parse if one
group could not split. The trial does not establish an optimum.

### Include reconstruction

We alternated parser order on 100 normalized sources. The grouped
variant now included selection and reconstruction. The table shows
all four measurements in ms. The individual parser ran first in
rounds 1 and 3. The first simple run includes cold parser setup.

| Source | Parser | 1 | 2 | 3 | 4 |
| --- | --- | ---: | ---: | ---: | ---: |
| Simple | Individual | 2,600.94 | 1,196.62 | 1,250.78 | 1,164.21 |
| Simple | Grouped | 536.45 | 340.40 | 405.00 | 339.62 |
| Six branches | Individual | 1,955.63 | 1,777.94 | 1,784.60 | 2,023.98 |
| Six branches | Grouped | 1,298.91 | 1,309.84 | 1,324.82 | 1,360.40 |

The comparison checked every code-data field except `timeToIndex`.
A broader fixture then exposed different empty cell dimensions for
files without conditionals in a group with conditionals. Both values
encoded as `[]`. We restored the individual parser's 0-by-0 cell
array and retained the exact field comparison.

## Scope and deployment

- Only normalized, unlimited source batches can group files. The
  disk reader, size-limited requests and single-document parser
  keep their individual behavior.
- Candidates start with a function signature that names the file.
  They end with a separate `end` line and a newline. The selector
  excludes package, private and class folders, section markers,
  block comments, class definitions, arguments blocks and additional
  function declarations. Text in a comment can also exclude a file.
- The parser combines up to 32 candidates with distinct names.
  It requires one implicit section and one complete scope per file.
  It checks names and boundaries. It leaves unsuitable groups for
  individual parsing. A group error triggers individual parsing so
  the original file receives its own diagnostic.
- Splitting restores public visibility and file-relative line numbers
  for declarations, identifiers, components and conditional keywords.
  The server still commits results by original path and write token.
  Each grouped file receives an equal share of the parser timing.
  Use the batch timer to measure elapsed work.
- The server requests a third handler output, the number of grouped
  files. Deploy the MATLAB folder and Node bundle together. The
  existing parser identity changes with the handler code. The first
  launch rebuilds older stored parses. The client protocol stays at v56.

Run the comparison from the language server root in MATLAB.

```matlab
addpath('matlab', 'tests/helpers')
testGroupedWorkspaceParsing()
```

The test compares grouped and individual results for 67 functions,
including repeated groups and a short final group. It exercises
branches, loops, exception handling, field access, global and
persistent variables, anonymous functions, handles and calls
between files. It also checks a mixed batch, duplicate names in different
folders, package files, a positive size limit and a single file.
