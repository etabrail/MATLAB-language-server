# Fresh edits in an open MATLAB function

A new nested function name, its call and a new numeric value took
**3.392 ms** at the median from the edit to the first matching symbol
in a 4,096-file workspace. Server `e8ba032` took 27.173 ms. The new
server finished first in 100 of 100 paired rounds. These times cover
successive edits to the same open function. MATLAB still parses the
initial addition of a nested function.

See [inserting and removing statements](structural-edits.md) for the follow-up study.

See the [paired measurements and commands](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_fresh_edits.md)
and [raw observations](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-fresh-edits.csv).

## What caused the delay?

The [file visit study](file-visits.md) found little change when the
buffer stayed open. A new run of the same workload on `e8ba032` took
18.483 ms at the median and 40.939 ms at p95 over 48 edits. A query
on the next file took 1.696 ms at the median. Every edit changed the
input to `parseInfoFromDocument`.

We called the MATLAB handler twice to warm it up. We then profiled
100 calls on the same package path with a new name and value each
time. The profiler recorded 1,599.92 ms in `computeCodeData`,
780.63 ms in `getSectionData`, 696.03 ms in `analyzeCode` and
108.97 ms in `parseConditionalBlocks`. These inclusive times overlap.
The profile includes instrumentation overhead. It suggested that
skipping a parse could save more than reducing reply traffic.

## Trials

Each cell below gives the median and inclusive p95 in ms for the first
query after a change. Compare workers within each row. The pilots used
separate sessions. The CSV also records the next query in `warm`.

| Trial | Pairs | Baseline | Candidate | Wins |
| --- | ---: | ---: | ---: | ---: |
| `leanAB` and `leanBA`, smaller regular reply | 80 | 17.766 / 30.204 | 17.094 / 30.411 | 40 |
| `fixedAB`, same width only | 40 | 20.111 / 54.265 | 2.382 / 4.082 | 39 |
| `width`, same width only | 32 | 19.403 / 37.717 | 20.008 / 46.121 | 17 |
| `width`, adjust columns | 32 | 19.403 / 37.717 | 2.252 / 3.383 | 32 |
| `many`, adjust columns in a large function | 12 | 257.771 / 365.731 | 7.754 / 10.305 | 12 |
| `copy`, copy the full parse | 16 | 265.863 / 310.268 | 8.280 / 9.973 | 16 |
| `copy`, share unaffected identifiers | 16 | 265.863 / 310.268 | 2.840 / 4.236 | 16 |
| `small`, copy the full parse | 36 | 21.068 / 57.507 | 2.386 / 2.861 | 36 |
| `small`, share unaffected identifiers | 36 | 21.068 / 57.507 | 2.196 / 2.821 | 36 |

1. **Reduce duplicate traffic.** After a local pipe write, `lean`
   returned an empty regular response. The median paired saving was
   0.020 ms. That change also removed the second usable response.
   We kept both responses.
2. **Reuse positions.** The `fixed` build accepted changes that kept
   token widths constant. Round five changed `step9` to `step10` and
   9 to 10. That round took 20.252 ms against 17.369 ms. Alternating
   short and long names in `width` removed the advantage.
3. **Adjust positions.** The `shift` build copied the parse and
   applied each width difference after the old token end. It won
   every `width` round. Adding 500 unchanged assignment lines still
   raised its median to 7.754 ms in `many`.
4. **Reduce copying.** The `new` build shares identifiers on lines
   with no column changes. It creates new objects for changed names
   and ranges. The large function benefited most. We kept this version.
   It also accepts ordinary comments and strings on unchanged lines.

## Which edits qualify?

The indexer requires a successful parse for the same URI, MATLAB
session and analysis limit. It requires an indexed open version for
a change to the text. The existing size check and generation check
still apply. Each commit records the submitted source and version.

[UpdateFunctionParse](../src/indexing/UpdateFunctionParse.ts) compares
lines in function files. It accepts changes to decimal digits and one
consistent rename of a nested declaration and its direct calls. Every
occurrence must match the old parse. The new name must be unused in
the file. A change can affect several columns on one line. The updater
uses the old offsets for all adjustments.

MATLAB handles changes to separators, line counts, classes and scripts.
It also handles partial renames, edits on lines with quotes or comments,
and files with continuation markers, block comments or `arguments`.
The protocol and client API stay at their previous versions.

## Verification

Run `npm test` and `npm run lint`. With MATLAB on the path, run
`node --import tsx tests/helpers/verifyFunctionEdits.ts`. The helper
parses each version independently with MATLAB. It compares the entire
result except `timeToIndex` and checks that each previous result stays
unchanged. It also checks that column changes compose across edits.

An early test used `f` for both a variable and a proposed function name.
The updater returned control to MATLAB. We kept a collision test and
used `apply` for the variable in the comparison. All 140 updates across
20 function bodies matched MATLAB R2026b. The TypeScript check, source
lint and 1,458 server tests passed. Webpack reported seven dependency
warnings on each build.
