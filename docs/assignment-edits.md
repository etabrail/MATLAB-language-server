# Faster MATLAB symbol queries after assignment replacements

Switching from `y = y + 1;` to `y = abs(x);` keeps both parameters
in scope. Server `488b65a` could [insert or remove](structural-edits.md)
such a statement. It still sent the entire function to MATLAB when a
user replaced the expression. In an open buffer with 64 indexed files,
the first matching symbol took 20.989 ms at the median over 24 edits.
The following query on another file took 1.638 ms.

With the final updater the one-line median fell from **21.598 to
2.362 ms** over 64 live pairs. Replacing one assignment with three
and reversing the change fell from **26.268 to 2.976 ms**. A watched
file on disk went from **27.710 to 2.318 ms**. The updated server
won all 192 pairs across these three workloads.

The [Serena study](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_assignment_edits.md)
gives both launch orders, the controls and the live commands.
The [individual timings](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-assignment-edits.csv)
include the initial run, the pilot and the final trials.

The [local variable study](local-edits.md) tests adding and removing bindings.

## Which edits can avoid the MATLAB call?

1. **Replace one line.** The pilot required exactly one changed line.
   It checked both assignments with the existing statement reader.
   It removed the old identifiers and inserted the new ones at the
   same line. The live median fell from 22.584 to 2.026 ms. It won
   20/20 pairs. Alternating one and three assignments took 19.438
   versus 18.777 ms with 11/20 wins. That edit still went to MATLAB.
2. **Replace a contiguous group.** Use the common prefix and suffix
   to locate both spans. Find the innermost function that contains the
   old span. Check both spans at a known statement boundary. Collect
   records only from the new statements. Skip the old records and move
   later ranges by the net change in line count. This also handles a
   complete simple `if` block. The first version aligned the suffix by
   copying the removed lines into the new line array before comparing
   tokens. It rebuilt identifiers even for a one-digit change.
3. **Preserve the cheap digit update.** When a single changed line
   differs only in decimal tokens, leave the comparison to the existing
   token pass. Compare retained lines directly at their old and new
   positions. This removes the array copy. Share the first changed line
   across the layout, statement and token checks.

[StatementEdit](../src/indexing/StatementEdit.ts) requires a single
implicit section. Assignments can target an input or output parameter.
The right side can use a parameter, a decimal integer, a single binary
arithmetic operation or a direct call with one parameter. An optional
`if` compares a parameter with an integer. A change that introduces
or removes a local variable still requires MATLAB.

[UpdateFunctionParse](../src/indexing/UpdateFunctionParse.ts) retains
the original insertion and deletion path for edits that also rename a
nested function or change numbers elsewhere. The updater preserves
prior snapshots. The session, revision and index commit rules stay
the same. This change needs no additional cache or protocol change.

## How much work moved into Node?

The [Node benchmark](../tests/helpers/benchmarkFunctionLayout.cjs)
starts with 500 repeated assignments. It uses an independent MATLAB
parse for each source. It times the update alone. It checks each
accepted result against MATLAB on the first warmup. For each edit and
build, it rotates the order over 50 warmups and 200 timed calls.

In the first run a final digit change took 40.55 microseconds at the
median on the baseline, 87.15 with the one-line pilot and 74.60 with
the group update. We repeated the comparison with the final version
in place of the pilot. Each cell below gives median / inclusive p95
in **microseconds** for that repeat.

| Edit | Baseline | Group update | Final |
| --- | ---: | ---: | ---: |
| Replace one assignment | 43.70 / 49.72 | 76.65 / 108.31 | 76.65 / 103.51 |
| Replace one with three | 84.30 / 96.34 | 94.40 / 112.60 | 93.85 / 121.09 |
| Change the last digit | 46.70 / 50.51 | 71.75 / 86.52 | 39.00 / 44.85 |
| Add a nested function | 45.80 / 49.80 | 37.20 / 43.13 | 37.05 / 40.40 |
| Insert a comment | 64.75 / 97.73 | 65.60 / 74.77 | 64.80 / 76.31 |
| Reindent assignments | 297.50 / 480.22 | 286.65 / 443.82 | 271.05 / 448.35 |

The baseline declined both replacements. All three builds declined
the new declaration. Those cells exclude the subsequent MATLAB call.
For the digit edit the final build beat the group update in 199 of 200
rounds and the baseline in 191. The two group versions split the
three-line replacement rounds 100 to 100.

The [7,200 samples](assignment-update-trials.csv) use milliseconds.
`micro` compares `base`, `one` and `span`. The `repeat` trial compares
`base`, `span` and `final`. Pair observations by trial, edit and round.
The live trials used production bundles. The Node benchmark loaded
the TypeScript modules directly.

## Reproduce and verify

Install dependencies in both checkouts. Set `$base` to the checkout
of `488b65a`. Run these commands from the new checkout with MATLAB
on the path.

```powershell
node tests/helpers/benchmarkFunctionLayout.cjs $base .
node --import tsx tests/helpers/verifyFunctionEdits.ts
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
```

The [comparison helper](../tests/helpers/verifyFunctionEdits.ts)
checked 385 successive edits against fresh R2026b parses. All fields
except `timeToIndex` matched. It also checked that each prior result
stayed unchanged. The 63 new comparisons cover calls, arithmetic,
parameter writes, nested functions, branches and long bodies.

TypeScript, lint and 1,469 tests passed. Both builds reported seven
webpack warnings. The live bundle resolved `bundleProbe.m` on
protocol 56. Measurements used Windows 11 Pro on an Intel Core Ultra
9 285H with Node 26.15.1 and Python 3.13.18.
