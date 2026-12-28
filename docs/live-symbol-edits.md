# Returning a live MATLAB document parse sooner

For one open function in 4,096 packages, the [previous catalog
study](symbol-edits.md) measured 99.140 ms from an editor change to the
first result. A fresh run of `bb8a238` took 90.965 ms at the median,
with a 102.820 ms p95 over 32 rounds. We used new paired measurements
for the comparison. The updated local Windows path took **24.498 ms**
at the median versus 91.552 ms with the same client. See the
[paired results and commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_live_edits.md).

See [opening and closing indexed files](file-visits.md) for disk changes and parse reuse.

## Locate the delay

An immediate `matlab/querySymbols` request flushes pending edits before
it reads the workspace. It does not wait out the 500 ms typing delay.
We added temporary timestamps at `onDidChangeContent`, the start and
return of `MVM.feval`, completion of `ensureAllOpenDocumentsIndexed`,
the catalog query and the return from the provider. MATLAB used
`tic` and `toc` around `computeCodeData` and returned milliseconds as a
second output. We recorded the first query after each edit. The
neighbor query had no pending edit.

The table gives medians in ms from the [phase samples](live-edit-phases.csv).
Each session discarded four warmups. The small session ran 16 rounds
and the large one ran 24. They used the same change in `calc0.m`.

| Interval | 16 packages | 4,096 packages |
| --- | ---: | ---: |
| Client change through result | 92.025 | 91.522 |
| Change handler entry to MATLAB call | 0.384 | 0.362 |
| Entire MATLAB call | 88.179 | 86.819 |
| Inside the MATLAB handler | 12.024 | 9.695 |
| Call minus handler, by round | 76.905 | 77.933 |
| Call return through open document flush | 0.265 | 0.865 |
| Workspace checks before catalog query | 0.134 | 0.637 |
| Catalog query through provider return | 0.140 | 0.728 |
| Remaining client and transport time | 2.426 | 2.087 |

The handler and the difference are parts of the entire call. Compute
differences within each round. Medians of parts need not add to the
overall median. The CSV records those intervals as `live`, `pre`, `call`,
`handler`, `other`, `commit`, `workspace`, `query` and `outside`.
`warm` is a separate request. `small` and `phases` identify the two runs.

## Which part of the call can we shorten?

We ran these pilots at 16 packages because the wait outside the
handler was similar at both sizes. Each pilot used the same live
MATLAB parser. No result came from a text cache.

1. **Reduce conversion work.** We rotated three paths in one session
   for 20 rounds each (`variants`). The original MATLAB data array
   response took 91.304 ms from edit to result (mode 0). Returning
   `jsonencode` text through the same call took 91.466 ms (mode 1).
   A dedicated publish and subscribe handler on the existing MATLAB
   connection took 92.281 ms (mode 2). The latter two included JSON
   encoding in the handler. Neither reduced the wait.
2. **Test for a scheduling window.** We delayed the start of the call
   by 0, 20, 45, 70 or 100 ms in rotation, with ten observations per
   delay. The call itself took 88.186, 78.827, 93.355, 86.214 and
   86.113 ms respectively. Waiting first cost more than it saved.
3. **Locate the return interval.** In that trial we sampled the same
   host clock with `Date.now()` on both sides of `feval` and
   `java.lang.System.currentTimeMillis()` at MATLAB handler entry.
   With no inserted wait, entry took about 3 ms. The handler took
   9.051 ms. About 76 ms remained before Node got the result. These
   wall-clock differences are estimates. They cannot identify a
   particular transport queue.
4. **Try an extra message.** We published one empty message on the
   existing ready channel 6, 14, 24 or 40 ms after dispatch. We also
   tried no message. Over 15 calls per setting all five median call
   times were between 87.789 and 89.022 ms. We dropped the extra
   message. The [delay samples](live-edit-delays.csv) record both
   trials. `gap` delays the request and `pulse` schedules the extra
   message. Only the live interval includes the inserted wait.
5. **Send the parsed result through a Windows named pipe.** The
   `pipe` pilot (mode 1) took 14.344 ms at the median and 29.116 ms
   at p95 over 32 edits. The call took 11.566 ms including 8.497 ms
   in the handler. This was a single-worker prototype. Use the paired
   4,096-package results to estimate the effect of the final build.

## What changed

For a local Windows MATLAB session, the indexer creates a new named
pipe for each open document parse. It passes the reply ID with the
normal request. MATLAB parses the new text once. It writes the UTF-8
JSON result to the pipe and still returns the normal data array.
The server consumes the first complete reply and closes the pipe.
The regular response can supply the result when MATLAB cannot send
the early reply. Both routes use the same version and generation
checks. Remote sessions, other platforms and disk indexing retain
their existing request path. The analysis protocol stays at 56.

The extra encoding and duplicate response cost work. These timings
measure latency for small open buffers. They do not measure throughput
for concurrent edits or the cost of large replies.

## Check the data, including unsuccessful attempts

The first pipe implementation passed the symbol queries but differed from the
decoded MATLAB data in 63 of 64 direct comparisons. MATLAB JSON
converted scalar strings to text where the normal decoder preserved
one-element arrays. Only package names and section names differed.
The handler now represents these strings as cell arrays in its JSON copy.

We made a temporary copy of the server wait for both replies from
the same call. We decoded the regular result with `MdaParser` and
compared the full objects with `isDeepStrictEqual`. All 97 matched.
The inputs comprised 71 server test files, 12 Serena test resources,
four extra buffers (Unicode, a 500-assignment function, an incomplete
function and an empty file), one open and nine nested-function edits.
This comparison includes parse results with errors. It excluded timing
comparisons because waiting for both replies removes the latency gain.

The MATLAB regression test reads a real named pipe and checks package
and section shapes. The Node tests exercise overlapping generations,
UTF-8 data and receipt of only the regular response. All eight
`tParseInfoFromDocument` tests and 1,454 server tests passed.
