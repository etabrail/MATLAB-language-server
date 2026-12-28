# Faster symbol queries after a watched MATLAB file changes

On server `552d623`, a write to an indexed function could trigger a
full MATLAB parse even when the same edit in an open buffer used the
[incremental updater](fresh-edits.md). We tested which work we could
reuse between the notification and the first workspace symbol result.

Formatting a function on disk took **2.302 ms** at the median,
down from 23.601 ms over 64 pairs. With 500 extra assignments the
median fell from 399.580 to 5.109 ms over 32 pairs. The updated server
finished sooner in every pair for both workloads. Adding a new nested
function still requires MATLAB.

The [Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_watched_edits.md)
gives the final comparison, controls and reproduction commands.
The [live samples](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-watched-edits.csv)
also cover the experiments below. Each pair used independent Node
and MATLAB processes on one Windows 11 Pro host. The workers shared
a generated project. They alternated the first request each round.

## Can the indexer reuse a parse after an external write?

We changed the eligibility test in [Indexer](../src/indexing/Indexer.ts)
to admit closed entries. In the `pilot` trial we wrote a new nested
function into each of 12 files, then changed its name, call and
numeric value on each pass. Four warmups visited four different files.

| Measured rounds | Baseline median (ms) | Disk reuse (ms) | Wins |
| --- | ---: | ---: | ---: |
| 1 to 8, first nested declaration | 22.854 | 21.997 | 3/8 |
| 9 to 36, existing nested declaration | 19.999 | 2.167 | 28/28 |
| First declaration on 20 distinct files (`cold`) | 19.647 | 20.054 | 6/20 |
| Rename on 20 distinct files (`gateRename`) | 19.735 | 2.013 | 20/20 |

The gain depended on the existing declaration. We therefore started
the rename and formatting trials with that declaration on disk.
We kept first additions as a separate control.

The disk path still reads the file. It enforces the configured size
limit. Reuse requires a successful parse with the same canonical URI,
MATLAB session and analysis limit. The indexer commits the new text
and disk evidence under the current generation. An open document still
takes precedence. The first unsaved version on open keeps its old
eligibility rules. The change adds no history of earlier parses.

## Does indentation explain the remaining delay?

We compared two edits. One changes four spaces per level to two or
back again. The other also adds or removes two comment lines and a
blank line. Each cell gives the median time in ms from the notification
through the first depth-one result. Compare workers within a row.

| Trial | Implementation | Edit | Baseline | Updated | Wins |
| --- | --- | --- | ---: | ---: | ---: |
| `gateFormat` | Disk reuse only | Combined | 20.543 | 18.608 | 11/16 |
| `indentOnly` | Adjust columns only | Indent | 19.494 | 2.149 | 20/20 |
| `indentFormat` | Adjust columns only | Combined | 20.526 | 19.450 | 8/16 |
| `indentAB` | Match code lines | Indent | 26.065 | 2.591 | 32/32 |
| `formatAB` | Match code lines | Combined | 19.229 | 1.938 | 32/32 |
| `bigAB` | Match code lines, 500 extra assignments | Combined | 340.480 | 4.356 | 16/16 |

The first three trials used 64 files in eight packages. The last
three used 16 files in eight packages or eight files in four packages
for `bigAB`. Adjusting columns helped only when the lines stayed in
place. We replaced it with a pass that matches the code on both sides.

[UpdateFunctionParse](../src/indexing/UpdateFunctionParse.ts) requires
one implicit section and unchanged first and last lines for a layout
edit. A trailing newline leaves an empty last line. The matcher skips
blank lines and whole lines with a percent sign followed by
whitespace or the end of the line. It compares the remaining lines
in order after removing leading tabs and spaces. It records the new
line and indentation difference for each moved line.

The updater moves both ends of ranges, including identifier components,
nested declarations, section bounds and control-flow keywords. It shares
unchanged single-line identifiers with the old result. A change to the
text of an ordinary comment can leave all ranges intact. Other edits
still go through the existing statement and token checks. MATLAB handles
edits outside these rules, including new declarations, changes to section
headings and changes to inline comments.

## What does the extra pass cost?

We timed only the Node updater with a function containing 500 repeated
assignments. The first version checked every line for comments.
In the initial trial a one-digit change near the end took 100.95
microseconds at the median, up from 56.60. We tried skipping the
identical prefix before inspecting any comments.

The repeat measured all three versions in the same process.
The cells give median / inclusive p95 in **microseconds**.

| Edit | Baseline | Check every line | Skip common prefix |
| --- | ---: | ---: | ---: |
| Change a final digit | 45.80 / 81.28 | 80.30 / 147.91 | 59.00 / 102.82 |
| Add a nested function | 47.95 / 71.52 | 80.80 / 99.81 | 60.55 / 111.95 |
| Insert a comment near the end | 52.65 / 68.55 | 105.45 / 141.28 | 82.40 / 105.99 |
| Reindent all assignments | 35.10 / 50.61 | 363.60 / 641.51 | 358.55 / 660.55 |

For the last two rows the baseline stopped without a result. All
three versions declined the new declaration. These timings exclude
the subsequent MATLAB call. The final code beat the full scan in
178/200 digit edits and 193/200 comment insertions. A digit edit still
cost 13.20 microseconds more than the baseline at the median. The
new-declaration p95 also rose. We kept the prefix skip and measured
the production bundle again in both launch orders.

[The Node benchmark](../tests/helpers/benchmarkFunctionLayout.cjs)
obtains independent parses from MATLAB. It rotates execution order
and checks each accepted result against MATLAB on the first warmup.
Each case has 50 warmups and 200 measured calls per build.
[The 4,000 observations](function-layout-trials.csv) use milliseconds.
`initial` compared `base` with `layout`. `repeat` added `prefix`, the
final build. To reconstruct `layout`, remove the loop that skips the
equal prefix in `planLayoutEdit`. To compare the baseline and final
versions, run the following from the final checkout with dependencies
installed in both. Set `$base` to the baseline checkout.

```powershell
node tests/helpers/benchmarkFunctionLayout.cjs $base .
```

## Verification

Run `npm.cmd test`, `npm.cmd run lint` and `npm.cmd run package`.
TypeScript, lint and 1,468 tests passed. Webpack reported seven warnings
on both builds. `node build/checkBundle.cjs --live` resolved
`bundleProbe.m` using protocol 56.

Run `node --import tsx tests/helpers/verifyFunctionEdits.ts` with
MATLAB on the path. All 322 successive changes matched fresh MATLAB
R2026b parses, excluding `timeToIndex`. The helper also checked the
previous result for mutation. The 88 new comparisons cover tabs,
comment edits, multiline references, nested functions, branches,
loops, exception handlers, local functions and files without a
final newline.
