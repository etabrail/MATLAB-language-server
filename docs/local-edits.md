# Updating MATLAB locals after an edit

The [nested binding study](nested-bindings.md) continues the capture experiment below.

The [assignment study](assignment-edits.md) changed expressions that
used parameters. On server `448f7cd`, adding or removing a temporary
variable still sent the entire function to MATLAB. In the first run
here, 32 alternating edits took **32.092 ms** at the median and
80.302 ms at p95. The unchanged neighbor took 1.683 / 2.494 ms.

For a local added or removed after 500 existing assignments, the
median time to the first symbol fell from **286.277 to 3.164 ms**
over 32 pairs. For a change to a watched file on disk it fell from
**20.618 to 2.093 ms** over 64 pairs. The new server won every pair
in both trials.

The [Serena report](https://github.com/etabrail/serena/blob/main/docs/03-special-guides/matlab_local_edits.md)
separates additions and removals. It includes the launch orders,
control edits and [live samples](https://github.com/etabrail/serena/blob/main/docs/_static/matlab-local-edits.csv).

## What can change outside the edited lines?

We asked MATLAB R2026b to parse the same file with and without a
variable in the parent function. In this example, deleting the
assignment to `abs` changes the meaning of the nested expression.

```matlab
function y = trial(x)
    abs = x;
    y = inner(x);
    function z = inner(v)
        z = abs(v);
    end
end
```

With the assignment, MATLAB reports `abs` in the nested function as a
variable reference. Without it, MATLAB reports a function or unbound
reference. Keeping the old records for the nested function would
give the wrong result. We also observed that a read before an assignment
in the same function can refer to the new variable.

## Experiments

1. **Check one name at a time.** Collect the assignment targets in
   each changed span before reading the operands. For a new local,
   search all retained lines for that name as a whole word. Decline
   the edit on a match. Replacing an arithmetic assignment with two
   statements using `offset` and reversing the change took 1.798 ms
   at the median against 28.561 ms. All 20 pairs improved.
2. **Measure a false match.** With `% Compute the offset.` immediately
   above the edit the same pilot took 21.467 ms against 22.127 ms.
   It won only 11/20 pairs. We excluded full-line comments from the
   retained-name check. The isolated updater now matched MATLAB for
   the commented example. It still scanned the source once per name.
   Adding 32 locals after 500 assignments cost 376.50 microseconds at
   the median in the first Node trial.
3. **Search for the names together.** Build one whole-word expression
   from the distinct local identifiers. Check the retained lines once
   per changed side. We also allowed reads of previously defined
   variables in the same scope. The first build omitted the enclosing
   scope lookup. The benchmark stopped before timing. We restored the
   lookup and repeated the build and the complete comparison.

[StatementEdit](../src/indexing/StatementEdit.ts) checks each side
independently. It accepts parameter writes and simple local assignments
in the existing statement grammar. It can read a parameter, a variable
defined in the changed group or an earlier definition in the same
function. It records each assignment as both a definition and a
reference. Only the new side contributes records to the updated parse.

Retained names in code, strings or trailing comments can prevent reuse.
A matching name in a different function can also prevent it. The check
favors a fresh MATLAB parse when the meaning of other expressions could
change. The existing parser handles variable indexing such as `t(v)`,
loop declarations and edits outside the supported grammar. The index
keeps the same revision checks and protocol.

## What does the extra work cost?

The [benchmark](../tests/helpers/benchmarkFunctionLayout.cjs) uses a
function with 500 repeated assignments. It replaces a final assignment,
inserts a new declaration or changes existing text. It checks each
accepted result against an independent MATLAB parse on the first
warmup. It rotates build order over 50 warmups and 200 measured calls
per case and build.

The table gives median / inclusive p95 in **microseconds** from the
second run. The timer covers the Node updater only. A decline still
requires a MATLAB call outside this timer.

| Edit | Baseline | Scan per name | Group names |
| --- | ---: | ---: | ---: |
| Add one local | 62.15 / 87.12 | 98.90 / 131.15 | 101.25 / 156.66 |
| Name in a comment | 53.05 / 74.93 | 101.75 / 138.34 | 100.85 / 151.39 |
| Two dependent locals | 53.10 / 68.52 | 110.20 / 141.79 | 102.00 / 129.02 |
| 32 locals | 45.40 / 87.74 | 308.05 / 532.78 | 105.75 / 210.90 |
| Parameter assignment | 80.35 / 149.88 | 68.30 / 125.84 | 69.10 / 127.96 |
| Final digit | 33.95 / 50.91 | 34.25 / 52.00 | 34.20 / 50.91 |
| New nested declaration | 42.85 / 56.55 | 49.35 / 69.31 | 50.75 / 72.41 |

The baseline declined the first four rows. All three declined the
new declaration. Grouping beat the per-name scan in 198/200 trials
for 32 locals and 178/200 for two. It won only 76/200 for one local.
We kept grouping for the gain on larger edits. One local cost 2.35
microseconds more at the median. The new declaration also cost 7.90
microseconds more than the baseline.

The [12,000 observations](local-update-trials.csv) use milliseconds.
Pair by trial, edit and round. `micro` compares `base`, `pilot` and
`comments`. The `repeat` trial compares `base`, `comments` and
`group`. The CSV includes the acceptance decision, request position
and additional controls for formatting and statement replacements.

## Reproduce and verify

Install dependencies in the baseline and final checkouts. Set
`$base` to server `448f7cd`. Run from the final checkout with
MATLAB on the path.

```powershell
node tests/helpers/benchmarkFunctionLayout.cjs $base .
node --import tsx tests/helpers/verifyFunctionEdits.ts
npm.cmd test
npm.cmd run lint
npm.cmd run package
node build/checkBundle.cjs --live
```

The [differential check](../tests/helpers/verifyFunctionEdits.ts)
compared 521 successive changes with fresh MATLAB parses. It excluded
only `timeToIndex` and checked the previous snapshot for mutation.
The 136 new comparisons include forward reads, repeated assignments,
comments, existing locals, branches, nested functions and a sequence
that adds 24 distinct locals and then removes them in reverse order.
It also confirmed the change in classification of `abs(v)` above
and checked that both directions defer to MATLAB.

TypeScript, lint and 1,470 tests passed. The live bundle resolved
`bundleProbe.m` on protocol 56. Both production builds reported
seven webpack warnings. Measurements used Windows 11 Pro, Intel
Core Ultra 9 285H, Node 26.15.1, MATLAB R2026b and Python 3.13.18.
