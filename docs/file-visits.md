# Opening and closing indexed MATLAB files

Serena can open an indexed file, query its symbols, then close it and
query the workspace again. With 4,096 packages, the median for this
cycle fell from **98.119 to 7.441 ms**. A cycle with an unsaved
edit and discard took **78.279 ms**, down from 118.799 ms. Both measurements include
two workspace requests. See the [client measurements and commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_file_visits.md)
and [individual observations](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-file-visits.csv).

See [fresh edits in an open function](fresh-edits.md) for changes while a buffer stays open.
See [discarding an unsaved edit](discard.md) for disk reuse and changes in declaration count.
See [watched edits and formatting](watched-edits.md) for changes to indexed functions on disk.

## Where did the time go?

Server `1d70cb8` already had an [early reply for open documents](live-symbol-edits.md).
In a 12-round pilot with 16 packages, opening an unchanged file and
asking for its symbols took 19.838 ms at the median. Closing it and
asking again took 74.988 ms. The index still held the normalized
source and raw MATLAB result at each transition. Both transitions
called the parser. Only the open call used the early reply.

We tested two hypotheses in four processes on the same 32 packages.
The table gives medians in ms across 20 measured rounds per process.
We summed the two intervals in each round before taking each cycle
median. The last three columns describe a second file. The client adds
a new nested function immediately after opening that file.

| Server | Open | Close | Unchanged cycle | Open and edit | Discard | Edited cycle |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 16.433 | 75.573 | 92.726 | 32.971 | 59.508 | 94.472 |
| Early disk reply only | 17.475 | 16.252 | 34.546 | 46.589 | 17.849 | 71.881 |
| Reuse only | 2.636 | 1.628 | 4.237 | 20.851 | 73.994 | 94.707 |
| Both | 2.804 | 1.512 | 4.556 | 19.546 | 16.080 | 36.892 |

1. **Shorten the return from MATLAB.** The `pipe` variant moved
   the local Windows session check into the shared single-file
   parser. This let a disk parse use the same early reply as an open
   document. Close time fell in all 20 pairs. Open and edit rose
   in 16 pairs. The edited cycle improved in 16 pairs.
2. **Avoid parsing the same input.** The `reuse` variant returned
   the current successful raw result when its original canonical URI
   and normalized source matched. It kept the ordinary disk reply.
   All 20 unchanged cycles improved. Discarding an edit still required
   a parse. The edited cycle improved in only 11 pairs. Its median
   rose by 0.235 ms.
3. **Combine the changes.** The `new` variant used both paths.
   It improved both cycles in all 20 pairs. At 4,096 packages the
   unchanged median fell from 97.273 to 6.560 ms and the edited
   median fell from 104.604 to 70.417 ms across two launch orders
   (`largeAB` and `largeBA`). We kept both changes. Each new nested
   declaration changes the record count and triggers a full catalog
   rebuild. Removing that declaration triggers another rebuild.

Each pilot worker kept its own MATLAB session and a fixed analysis limit.
We then scoped reuse to those inputs and repeated the comparison
with fresh processes. Use `visitAB` and `visitBA` for the final result.

## What can the index reuse?

The original parsed URI belongs to `entry.codeInfo`. A lifecycle
transition can already have updated `entry.uri`. The indexer checks
the parsed URI, the normalized source, a successful status, the MATLAB
session revision and the analysis limit. A weak map associates each
raw result with its parser settings. Batch results share one settings
object. The map does not retain a second source or a history of edits.

The disk path reads the file again. The open path takes the current
buffer. Both enforce the size limit before lookup. Both commit through
the existing generation token, update source evidence and rebuild any
class contributions. A change from LF to CRLF therefore supplies a new
disk revision even when MATLAB would see the same text.

For a new parse on local Windows, the first complete response wins.
MATLAB still produces the regular response. Remote sessions and other
platforms use the regular response on a miss. Batch parsing keeps its
existing transport. Protocol 56 and the client API stay unchanged.

When disk indexing and document indexing overlap, they can share
one pending MATLAB parse. The file path, normalized source, analysis
limit and established session must match. Each caller still checks
its own write generation. The server drops the pending entry when
the request completes or fails.

## Verification

The tests exercise an unchanged BOM and CRLF file, an external edit
while open, a new MATLAB session and two changes to the analysis limit.
The initial suite had three failures in the rename and safe delete
tests. Their packaged code fixture passed an empty object as the
lifecycle manager. It now uses the same lifecycle class as the index
tests. The TypeScript check, source lint and all 1,456 tests passed.
The build reported seven dependency warnings on both revisions.
